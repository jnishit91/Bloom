import { createAdminClient } from "@/lib/supabase/admin";

const SIGNED_URL_TTL_SECONDS = 2 * 60 * 60;

/**
 * Resolve a stored lesson video reference to a playable URL.
 *
 * Paid videos live in the private "videos" Supabase Storage bucket.
 * Stored references may be:
 *   supabase://videos/<path>                      (new uploads)
 *   https://<ref>.supabase.co/storage/v1/object/public/videos/<path>
 *   https://<ref>.supabase.co/storage/v1/object/sign/videos/<path>?token=…
 * For those, mint a short-lived signed URL. Call this only after the
 * enrolment/free-preview check has passed. External URLs pass through.
 */
export async function resolveVideoUrl(
  stored: string | null,
): Promise<string | null> {
  if (!stored) return null;

  const storagePath = extractVideosPath(stored);
  if (!storagePath) return stored;

  try {
    const admin = createAdminClient();
    const { data, error } = await admin.storage
      .from("videos")
      .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);
    if (error || !data?.signedUrl) {
      console.error("Failed to sign video URL:", error?.message);
      return null;
    }
    return data.signedUrl;
  } catch (err) {
    console.error("Failed to sign video URL:", err);
    return null;
  }
}

function extractVideosPath(stored: string): string | null {
  try {
    if (stored.startsWith("supabase://videos/")) {
      return decodeURIComponent(stored.slice("supabase://videos/".length));
    }
    const match = stored.match(
      /\/storage\/v1\/object\/(?:public|sign)\/videos\/([^?]+)/,
    );
    return match ? decodeURIComponent(match[1]!) : null;
  } catch {
    return null;
  }
}
