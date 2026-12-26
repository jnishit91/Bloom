import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyWebhookSignature } from "@/lib/razorpay";

interface RazorpayPaymentEntity {
  id?: string;
  order_id?: string;
  status?: string;
  amount?: number;
  currency?: string;
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";

  if (!verifyWebhookSignature(rawBody, signature)) {
    console.error("Webhook signature verification failed");
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let payload: {
    event?: string;
    payload?: { payment?: { entity?: RazorpayPaymentEntity } };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const event = payload.event;
  if (event !== "payment.captured" && event !== "payment.failed") {
    return NextResponse.json({ status: "ignored", event });
  }

  const payment = payload.payload?.payment?.entity;
  if (!payment?.id || !payment.order_id) {
    return NextResponse.json({ error: "Malformed payment event" }, { status: 400 });
  }

  const supabase = createAdminClient();
  const { data: enrollment, error: findError } = await supabase
    .from("enrollments")
    .select("id, status, amount_paid, razorpay_payment_id, user_id, course_id")
    .eq("razorpay_order_id", payment.order_id)
    .maybeSingle();

  if (findError) {
    console.error("Webhook enrolment lookup failed:", findError);
    return NextResponse.json({ error: "Database lookup failed" }, { status: 500 });
  }
  if (!enrollment) {
    console.error("No enrolment found for order:", payment.order_id);
    return NextResponse.json({ status: "no_enrollment" });
  }

  if (event === "payment.captured") {
    if (
      enrollment.status === "active" &&
      enrollment.razorpay_payment_id === payment.id
    ) {
      return NextResponse.json({ status: "already_active" });
    }

    // Never activate on a mismatched amount/currency/status, even with a
    // valid signature.
    const expectedPaise = (enrollment.amount_paid ?? 0) * 100;
    if (
      payment.status !== "captured" ||
      payment.currency !== "INR" ||
      payment.amount !== expectedPaise ||
      expectedPaise <= 0
    ) {
      console.error("Webhook payment mismatch for order:", payment.order_id);
      return NextResponse.json({ status: "payment_mismatch" });
    }

    // Double payment: another enrolment already grants access (e.g. two
    // pending orders both paid, or a manual grant). Do not activate a
    // second row (unique index) or retry forever — flag it for refund.
    const { data: existingAccess } = await supabase
      .from("enrollments")
      .select("id")
      .eq("user_id", enrollment.user_id)
      .eq("course_id", enrollment.course_id)
      .in("status", ["active", "manual"])
      .neq("id", enrollment.id)
      .maybeSingle();
    if (existingAccess) {
      console.error(
        "Duplicate captured payment needs refund:",
        payment.id,
        "enrolment",
        enrollment.id,
      );
      await supabase
        .from("enrollments")
        .update({
          note: `DUPLICATE PAYMENT — refund required (payment ${payment.id})`,
          razorpay_payment_id: payment.id,
        })
        .eq("id", enrollment.id);
      return NextResponse.json({ status: "duplicate_payment_flagged" });
    }

    // Allow pending AND failed: a customer whose first attempt failed and
    // who then pays successfully on the same order must be enrolled.
    const { data: updated, error: updateError } = await supabase
      .from("enrollments")
      .update({
        status: "active",
        razorpay_payment_id: payment.id,
        enrolled_at: new Date().toISOString(),
      })
      .eq("id", enrollment.id)
      .in("status", ["pending", "failed"])
      .select("id");

    if (updateError) {
      console.error("Failed to activate enrolment:", updateError);
      return NextResponse.json({ error: "Database update failed" }, { status: 500 });
    }
    if (!updated || updated.length === 0) {
      return NextResponse.json({ status: "already_processed" });
    }
    return NextResponse.json({ status: "activated" });
  }

  // payment.failed — only a still-pending enrolment moves to failed; a
  // late failure event must never revoke an active enrolment.
  const { error: updateError } = await supabase
    .from("enrollments")
    .update({ status: "failed", razorpay_payment_id: payment.id })
    .eq("id", enrollment.id)
    .eq("status", "pending");

  if (updateError) {
    console.error("Failed to mark enrolment failed:", updateError);
    return NextResponse.json({ error: "Database update failed" }, { status: 500 });
  }
  return NextResponse.json({ status: "marked_failed" });
}
