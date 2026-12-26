/**
 * Make the paid-video bucket private and rotate predictable object names.
 *
 * Run AFTER deploying the signed-URL app code:
 *   npm run secure:videos
 *
 * - Moves objects named like lessons/lesson-1.mp4 to unguessable names and
 *   updates any lesson rows that reference the old path.
 * - Flips the "videos" bucket to private so old public URLs stop working.
 */
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import * as path from "path";
import "dotenv/config";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET = "videos";

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error("❌ Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function listAll(prefix: string): Promise<string[]> {
  const { data, error } = await supabase.storage
    .from(BUCKET)
    .list(prefix, { limit: 1000 });
  if (error) throw new Error(`Listing ${prefix || "/"} failed: ${error.message}`);
  const paths: string[] = [];
  for (const entry of data ?? []) {
    const full = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.id === null) {
      paths.push(...(await listAll(full)));
    } else {
      paths.push(full);
    }
  }
  return paths;
}

async function main() {
  const { data: buckets, error: bucketsError } = await supabase.storage.listBuckets();
  if (bucketsError) throw new Error(bucketsError.message);
  const bucket = buckets?.find((b) => b.name === BUCKET);
  if (!bucket) {
    console.log(`ℹ No "${BUCKET}" bucket exists — nothing to secure.`);
    return;
  }

  const objects = await listAll("");
  const predictable = objects.filter((o) =>
    /(^|\/)lesson-\d+\.[a-z0-9]+$/i.test(o),
  );
  console.log(`Found ${objects.length} object(s); ${predictable.length} with predictable names.`);

  for (const oldPath of predictable) {
    const dir = path.posix.dirname(oldPath);
    const ext = path.posix.extname(oldPath).toLowerCase() || ".mp4";
    const newPath = `${dir === "." ? "" : `${dir}/`}${randomUUID()}${ext}`;
    const { error: moveError } = await supabase.storage
      .from(BUCKET)
      .move(oldPath, newPath);
    if (moveError) {
      throw new Error(`Moving ${oldPath} failed: ${moveError.message}`);
    }

    const reference = `supabase://${BUCKET}/${newPath}`;
    const { data: lessons } = await supabase
      .from("lessons")
      .select("id, video_url")
      .ilike("video_url", `%${oldPath}%`);
    for (const lesson of lessons ?? []) {
      const { error } = await supabase
        .from("lessons")
        .update({ video_url: reference })
        .eq("id", lesson.id);
      if (error) throw new Error(`Updating lesson ${lesson.id} failed: ${error.message}`);
    }
    console.log(`✅ Rotated ${oldPath} → ${reference} (${lessons?.length ?? 0} lesson row(s))`);
  }

  if (bucket.public) {
    const { error } = await supabase.storage.updateBucket(BUCKET, {
      public: false,
    });
    if (error) throw new Error(`Making bucket private failed: ${error.message}`);
    console.log(`✅ Bucket "${BUCKET}" is now private — old public URLs no longer work.`);
  } else {
    console.log(`ℹ Bucket "${BUCKET}" is already private.`);
  }
}

main().catch((err) => {
  console.error("❌ Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
