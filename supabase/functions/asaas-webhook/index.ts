import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const expectedToken = (Deno.env.get("ASAAS_WEBHOOK_TOKEN") ?? "").trim();
  const receivedToken = (req.headers.get("asaas-access-token") ?? "").trim();
  if (!expectedToken || !receivedToken || receivedToken !== expectedToken) {
    console.warn("Asaas webhook authentication mismatch", {
      expectedConfigured: expectedToken.length > 0,
      receivedHeaderPresent: receivedToken.length > 0,
      expectedLength: expectedToken.length,
      receivedLength: receivedToken.length,
    });
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const payload = await req.json();
    if (!payload?.id || !payload?.event) return new Response("Invalid event", { status: 400 });

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      (() => {
      const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.default) return parsed.default as string;
      }
      const fallback = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (fallback) return fallback;
      throw new Error("Chave Supabase SUPABASE_SECRET_KEYS não disponível no ambiente.");
    })(),
    );

    const { error: eventError } = await admin.from("asaas_webhook_events")
      .insert({ event_id: payload.id, event_type: payload.event, payload })
      .select("event_id").single();
    if (eventError) {
      if (eventError.code !== "23505") {
        console.error("Webhook persistence error", eventError);
        return new Response("Could not persist event", { status: 500 });
      }
      // Evento duplicado pode ser uma repetição após falha transitória; continue
      // o processamento idempotente em vez de descartá-lo.
    }

    const checkout = payload.checkout;
    if (checkout?.id && String(payload.event || "").startsWith("CHECKOUT_")) {
      let { data: checkoutOrder, error: checkoutLookupError } = await admin.from("payment_orders")
        .select("*").eq("asaas_checkout_id", checkout.id).maybeSingle();
      if (checkoutLookupError) throw checkoutLookupError;
      if (!checkoutOrder && checkout.externalReference) {
        const fallback = await admin.from("payment_orders").select("*").eq("id", checkout.externalReference).maybeSingle();
        checkoutOrder = fallback.data;
        if (fallback.error) throw fallback.error;
      }
      if (checkoutOrder) {
        const checkoutStatus = payload.event === "CHECKOUT_PAID" ? "PAID"
          : payload.event === "CHECKOUT_CANCELED" ? "CANCELED"
          : payload.event === "CHECKOUT_EXPIRED" ? "EXPIRED"
          : checkoutOrder.status;
        const { error: checkoutUpdateError } = await admin.from("payment_orders").update({
          status: checkoutStatus, asaas_checkout_id: checkout.id, updated_at: new Date().toISOString(),
        }).eq("id", checkoutOrder.id);
        if (checkoutUpdateError) throw checkoutUpdateError;

        if (checkoutOrder.kind === "store" && ["CHECKOUT_CANCELED", "CHECKOUT_EXPIRED"].includes(payload.event)) {
          const nextStoreStatus = payload.event === "CHECKOUT_EXPIRED" ? "expired" : "cancelled";
          const { error: storeCancelError } = await admin.from("store_plans").update({ status: nextStoreStatus })
            .eq("order_id", checkoutOrder.id).eq("status", "awaiting_payment");
          if (storeCancelError) throw storeCancelError;
        }
        if (checkoutOrder.kind === "store" && checkoutOrder.plan_code === "loja_fundador" && ["CHECKOUT_CANCELED", "CHECKOUT_EXPIRED"].includes(payload.event)) {
          const { error: founderCheckoutCancelError } = await admin.from("partner_accounts").update({
            billing_status: "cancelado", asaas_subscription_id: null, billing_payment_url: null,
          }).eq("user_id", checkoutOrder.user_id);
          if (founderCheckoutCancelError) throw founderCheckoutCancelError;
        }

        if (payload.event === "CHECKOUT_PAID") {
          if (checkoutOrder.kind === "single" && checkoutOrder.listing_id) {
            await admin.from("anuncios").update({ pagamento_status: "pago" })
              .eq("id", checkoutOrder.listing_id).eq("usuario_id", checkoutOrder.user_id);
          }
          if (checkoutOrder.kind === "monthly") {
            await admin.from("perfis").update({ plano_status: "ativo" }).eq("id", checkoutOrder.user_id);
            await admin.from("anuncios").update({ pagamento_status: "plano" })
              .eq("usuario_id", checkoutOrder.user_id).eq("status", "pendente");
          }
          if (checkoutOrder.kind === "boost") {
            const { data: boost, error: boostLookupError } = await admin.from("ad_boosts")
              .select("id,duration_days,status").eq("order_id", checkoutOrder.id).maybeSingle();
            if (boostLookupError) throw boostLookupError;
            if (boost && boost.status === "awaiting_payment") {
              const starts = new Date();
              const ends = new Date(starts.getTime() + Number(boost.duration_days) * 86400000);
              const { error: boostUpdateError } = await admin.from("ad_boosts").update({
                status: "active", starts_at: starts.toISOString(), ends_at: ends.toISOString(),
              }).eq("id", boost.id);
              if (boostUpdateError) throw boostUpdateError;
            }
          }
          if (checkoutOrder.kind === "store" && checkoutOrder.plan_code !== "loja_fundador") {
            const { data: storePlan, error: storeLookupError } = await admin.from("store_plans")
              .select("id,status").eq("order_id", checkoutOrder.id).maybeSingle();
            if (storeLookupError) throw storeLookupError;
            if (storePlan && storePlan.status === "awaiting_payment") {
              const starts = new Date();
              const ends = new Date(starts); ends.setUTCMonth(ends.getUTCMonth() + 1);
              const { error: storeUpdateError } = await admin.from("store_plans").update({
                status: "active", starts_at: starts.toISOString(), ends_at: ends.toISOString(),
              }).eq("id", storePlan.id).eq("status", "awaiting_payment");
              if (storeUpdateError) throw storeUpdateError;
            }

          }
        }
      }
    }

    const subscription = payload.subscription;
    if (subscription?.id && payload.event === "SUBSCRIPTION_CREATED" && subscription.externalReference) {
      const { data: subscriptionOrder, error: subscriptionLookupError } = await admin.from("payment_orders")
        .select("id,user_id,kind,billing_type,plan_code").eq("id", subscription.externalReference).maybeSingle();
      if (subscriptionLookupError) throw subscriptionLookupError;
      if (subscriptionOrder) {
        const { error: subscriptionUpdateError } = await admin.from("payment_orders").update({
          asaas_subscription_id: subscription.id, asaas_customer_id: subscription.customer || null,
          updated_at: new Date().toISOString(),
        }).eq("id", subscriptionOrder.id);
        if (subscriptionUpdateError) throw subscriptionUpdateError;
        if (subscriptionOrder.kind === "store" && subscriptionOrder.plan_code === "loja_fundador") {
          const { error: partnerBillingUpdateError } = await admin.from("partner_accounts").update({
            asaas_subscription_id: subscription.id, billing_status: "aguardando_pagamento",
            billing_type: subscription.billingType || subscriptionOrder.billing_type || null,
          }).eq("user_id", subscriptionOrder.user_id);
          if (partnerBillingUpdateError) throw partnerBillingUpdateError;
        }
        if (subscriptionOrder.kind === "monthly") {
          await admin.from("perfis").update({ plano_asaas_subscription_id: subscription.id })
            .eq("id", subscriptionOrder.user_id);
        }
      }
    }
    if (subscription?.id && ["SUBSCRIPTION_INACTIVATED", "SUBSCRIPTION_DELETED"].includes(payload.event)) {
      await admin.from("perfis").update({ plano_status: "pendente" })
        .eq("plano_asaas_subscription_id", subscription.id);
      const { data: storeOrder, error: storeOrderError } = await admin.from("payment_orders")
        .select("id").eq("asaas_subscription_id", subscription.id).eq("kind", "store").maybeSingle();
      if (storeOrderError) throw storeOrderError;
      if (storeOrder) {
        const { data: founderOrder } = await admin.from("payment_orders").select("user_id,plan_code").eq("id", storeOrder.id).maybeSingle();
        if (founderOrder?.plan_code === "loja_fundador") {
          const { error: partnerCancelError } = await admin.from("partner_accounts").update({
            billing_status: "cancelado", asaas_subscription_id: null, billing_payment_url: null,
          }).eq("user_id", founderOrder.user_id);
          if (partnerCancelError) throw partnerCancelError;
        }
        const { error: storeDeactivateError } = await admin.from("store_plans").update({ status: "cancelled" })
          .eq("order_id", storeOrder.id).eq("status", "active");
        if (storeDeactivateError) throw storeDeactivateError;
      }
    }

    const payment = payload.payment;
    if (payment?.id) {
      const externalReference = payment.externalReference;
      let query = admin.from("payment_orders").select("*");
      if (externalReference) query = query.eq("id", externalReference);
      else if (payment.subscription) query = query.eq("asaas_subscription_id", payment.subscription);
      else query = query.eq("asaas_payment_id", payment.id);
      let { data: order, error: orderLookupError } = await query.maybeSingle();
      if (orderLookupError) throw orderLookupError;
      if (!order && externalReference && payment.subscription) {
        const fallback = await admin.from("payment_orders").select("*")
          .eq("asaas_subscription_id", payment.subscription).maybeSingle();
        order = fallback.data;
        if (fallback.error) throw fallback.error;
      }
      if (!order && externalReference) {
        const fallback = await admin.from("payment_orders").select("*")
          .eq("asaas_payment_id", payment.id).maybeSingle();
        order = fallback.data;
        if (fallback.error) throw fallback.error;
      }

      if (order) {
        const paid = ["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"].includes(payload.event);
        const refunded = ["PAYMENT_REFUNDED", "PAYMENT_PARTIALLY_REFUNDED"].includes(payload.event);
        const nextStatus = paid ? "PAID" : refunded ? "REFUNDED" :
          payload.event === "PAYMENT_OVERDUE" ? "OVERDUE" : order.status;
        const { error: paymentUpdateError } = await admin.from("payment_orders").update({
          status: nextStatus, asaas_payment_id: payment.id,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id);
        if (paymentUpdateError) throw paymentUpdateError;

        if (order.kind === "single" && order.listing_id && paid) {
          await admin.from("anuncios").update({ pagamento_status: "pago" })
            .eq("id", order.listing_id).eq("usuario_id", order.user_id);
        }
        if (order.kind === "monthly") {
          if (paid) {
            await admin.from("perfis").update({
              plano_status: "ativo", plano_asaas_subscription_id: payment.subscription || order.asaas_subscription_id,
            }).eq("id", order.user_id);
            await admin.from("anuncios").update({ pagamento_status: "plano" }).eq("usuario_id", order.user_id).eq("status", "pendente");
          } else if (refunded || payload.event === "PAYMENT_OVERDUE") {
            await admin.from("perfis").update({ plano_status: "pendente" }).eq("id", order.user_id);
            await admin.from("anuncios").update({ pagamento_status: "nao_pago" }).eq("usuario_id", order.user_id).eq("status", "pendente");
          }
        }

        if (order.kind === "boost") {
          if (paid) {
            const { data: boost, error: boostLookupError } = await admin.from("ad_boosts")
              .select("id,duration_days,status").eq("order_id", order.id).maybeSingle();
            if (boostLookupError) throw boostLookupError;
            // Repetir o webhook não reinicia o prazo de um destaque já ativo.
            if (boost && boost.status === "awaiting_payment") {
              const starts = new Date();
              const ends = new Date(starts.getTime() + Number(boost.duration_days) * 86400000);
              const { error: boostUpdateError } = await admin.from("ad_boosts").update({
                status: "active", starts_at: starts.toISOString(), ends_at: ends.toISOString(),
              }).eq("id", boost.id);
              if (boostUpdateError) throw boostUpdateError;
            }
          } else if (refunded) {
            await admin.from("ad_boosts").update({ status: "refunded" }).eq("order_id", order.id);
          }
        }

        if (order.kind === "store" && order.plan_code === "loja_fundador") {
          const now = new Date();
          const { data: existingFounderPayment, error: founderPaymentLookupError } = await admin.from("founder_partner_payments")
            .select("id,status,paid_at").eq("asaas_payment_id", payment.id).maybeSingle();
          if (founderPaymentLookupError) throw founderPaymentLookupError;
          const paymentStatus = paid ? "PAID" : refunded ? "REFUNDED"
            : payload.event === "PAYMENT_OVERDUE" ? "OVERDUE" : String(payment.status || order.status);
          const paidAt = paid ? (payment.paymentDate || payment.clientPaymentDate || now.toISOString()) : null;
          let firstSettlement = false;
          const historyRow = {
            order_id: order.id, user_id: order.user_id, asaas_payment_id: payment.id,
            asaas_subscription_id: payment.subscription || order.asaas_subscription_id || null,
            amount: Number(payment.value || order.amount || 39),
            billing_type: payment.billingType || order.billing_type,
            status: paymentStatus, due_date: payment.dueDate || null,
            paid_at: paid ? paidAt : (existingFounderPayment?.paid_at || null), invoice_url: payment.invoiceUrl || payment.bankSlipUrl || null,
            updated_at: now.toISOString(),
          };
          if (!existingFounderPayment) {
            const { data: insertedPayment, error: insertPaymentError } = await admin.from("founder_partner_payments")
              .upsert(historyRow, { onConflict: "asaas_payment_id", ignoreDuplicates: true })
              .select("id").maybeSingle();
            if (insertPaymentError) throw insertPaymentError;
            firstSettlement = Boolean(paid && insertedPayment);
          } else if (paid && !existingFounderPayment.paid_at) {
            const { data: settledPayment, error: settleError } = await admin.from("founder_partner_payments")
              .update({ ...historyRow, paid_at: paidAt })
              .eq("id", existingFounderPayment.id).is("paid_at", null).select("id").maybeSingle();
            if (settleError) throw settleError;
            firstSettlement = Boolean(settledPayment);
          } else {
            const { error: historyUpdateError } = await admin.from("founder_partner_payments")
              .update(historyRow).eq("id", existingFounderPayment.id);
            if (historyUpdateError) throw historyUpdateError;
          }

          if (paid) {
            if (firstSettlement) {
              const { data: founderPlan, error: founderPlanLookupError } = await admin.from("store_plans")
                .select("id,status,starts_at,ends_at").eq("order_id", order.id).maybeSingle();
              if (founderPlanLookupError) throw founderPlanLookupError;
              if (founderPlan) {
                const currentEnd = founderPlan.ends_at ? new Date(founderPlan.ends_at) : null;
                const starts = founderPlan.starts_at ? new Date(founderPlan.starts_at) : now;
                const renewalBase = currentEnd && currentEnd > now ? currentEnd : now;
                const ends = new Date(renewalBase);
                const originalDay = ends.getUTCDate();
                ends.setUTCDate(1);
                ends.setUTCMonth(ends.getUTCMonth() + 1);
                const lastDayOfMonth = new Date(Date.UTC(ends.getUTCFullYear(), ends.getUTCMonth() + 1, 0)).getUTCDate();
                ends.setUTCDate(Math.min(originalDay, lastDayOfMonth));
                const { error: founderPlanUpdateError } = await admin.from("store_plans").update({
                  status: "active", starts_at: starts.toISOString(), ends_at: ends.toISOString(),
                }).eq("id", founderPlan.id);
                if (founderPlanUpdateError) throw founderPlanUpdateError;
              }
            }
            let nextDue = null;
            if (payment.dueDate) {
              const date = new Date(String(payment.dueDate) + "T00:00:00.000Z");
              if (!Number.isNaN(date.getTime())) {
                const originalDay = date.getUTCDate();
                date.setUTCDate(1);
                date.setUTCMonth(date.getUTCMonth() + 1);
                const lastDayOfMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
                date.setUTCDate(Math.min(originalDay, lastDayOfMonth));
                nextDue = date.toISOString().slice(0,10);
              }
            }
            const { error: partnerPaidError } = await admin.from("partner_accounts").update({
              billing_status: "em_dia", billing_last_paid_at: paidAt,
              billing_next_due_date: nextDue,
              ...(payment.invoiceUrl || payment.bankSlipUrl ? { billing_payment_url: payment.invoiceUrl || payment.bankSlipUrl } : {}),
              asaas_subscription_id: payment.subscription || order.asaas_subscription_id || null,
            }).eq("user_id", order.user_id);
            if (partnerPaidError) throw partnerPaidError;
          } else if (payload.event === "PAYMENT_OVERDUE" || refunded) {
            const { error: partnerOverdueError } = await admin.from("partner_accounts")
              .update({ billing_status: "inadimplente" }).eq("user_id", order.user_id);
            if (partnerOverdueError) throw partnerOverdueError;
            if (refunded) {
              const { error: founderRefundError } = await admin.from("store_plans")
                .update({ status: "refunded" }).eq("order_id", order.id);
              if (founderRefundError) throw founderRefundError;
            }
          }
        }

        if (order.kind === "store" && order.plan_code !== "loja_fundador") {
          if (paid) {
            const { data: storePlan, error: storeLookupError } = await admin.from("store_plans")
              .select("id,status").eq("order_id", order.id).maybeSingle();
            if (storeLookupError) throw storeLookupError;
            // Ativa uma única vez: reentregas do webhook não renovam indevidamente o mês.
            if (storePlan && storePlan.status === "awaiting_payment") {
              const starts = new Date();
              const ends = new Date(starts); ends.setUTCMonth(ends.getUTCMonth() + 1);
              const { error: storeUpdateError } = await admin.from("store_plans").update({
                status: "active", starts_at: starts.toISOString(), ends_at: ends.toISOString(),
              }).eq("id", storePlan.id).eq("status", "awaiting_payment");
              if (storeUpdateError) throw storeUpdateError;
            }
          } else if (refunded) {
            const { error: storeRefundError } = await admin.from("store_plans")
              .update({ status: "refunded" }).eq("order_id", order.id);
            if (storeRefundError) throw storeRefundError;
          }
        }
      }
    }

    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Asaas webhook error", error);
    return new Response("Webhook processing failed", { status: 500 });
  }
});
