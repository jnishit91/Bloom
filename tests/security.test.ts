import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "crypto";
import { safeRedirectPath } from "../src/lib/safe-redirect";
import { verifyWebhookSignature } from "../src/lib/razorpay";

test("safeRedirectPath allows same-site paths", () => {
  assert.equal(safeRedirectPath("/home"), "/home");
  assert.equal(safeRedirectPath("/courses/abc?access=required"), "/courses/abc?access=required");
  assert.equal(safeRedirectPath(null), "/home");
  assert.equal(safeRedirectPath(undefined), "/home");
  assert.equal(safeRedirectPath(""), "/home");
});

test("safeRedirectPath rejects open-redirect tricks", () => {
  for (const evil of [
    "https://evil.example/phish",
    "//evil.example/phish",
    "/\\evil.example",
    "\\\\evil.example",
    "@evil.example",
    "javascript:alert(1)",
    "/home\nhttps://evil.example",
  ]) {
    assert.equal(safeRedirectPath(evil), "/home", evil);
  }
});

test("verifyWebhookSignature accepts only the correct HMAC", () => {
  const secret = "test-webhook-secret";
  const body = JSON.stringify({ event: "payment.captured" });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  assert.equal(verifyWebhookSignature(body, signature, secret), true);
  assert.equal(verifyWebhookSignature(body, signature, "wrong-secret"), false);
  assert.equal(verifyWebhookSignature(body, "", secret), false);
  assert.equal(verifyWebhookSignature(body, signature, ""), false);
  assert.equal(verifyWebhookSignature(`${body} `, signature, secret), false);
});
