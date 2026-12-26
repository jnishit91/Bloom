import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  streamChat,
  chatCompletion,
  repairQuizJson,
  buildLessonSystemPrompt,
  buildSummarizePrompt,
  buildQuizPrompt,
  buildGlobalSystemPrompt,
  isAiAvailable,
  trimHistory,
  type ChatMessage,
} from "@/lib/ai";

const MAX_MESSAGE_CHARS = 4000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function quotaLimit(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

interface RequestBody {
  mode: "chat" | "summarize" | "quiz";
  message?: string;
  lessonId?: string | null;
  conversationId?: string | null;
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  const { mode, message } = body ?? {};
  // Clients send null for "none" — treat null as absent.
  const lessonId = body?.lessonId ?? undefined;
  const conversationId = body?.conversationId ?? undefined;

  if (!mode || !["chat", "summarize", "quiz"].includes(mode)) {
    return NextResponse.json({ error: "Invalid mode" }, { status: 400 });
  }
  if (lessonId !== undefined && (typeof lessonId !== "string" || !UUID_RE.test(lessonId))) {
    return NextResponse.json({ error: "Invalid lesson" }, { status: 400 });
  }
  if (
    conversationId !== undefined &&
    (typeof conversationId !== "string" || !UUID_RE.test(conversationId))
  ) {
    return NextResponse.json({ error: "Invalid conversation" }, { status: 400 });
  }
  if (mode === "chat") {
    if (typeof message !== "string" || !message.trim()) {
      return NextResponse.json({ error: "Message required" }, { status: 400 });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `Message is too long (max ${MAX_MESSAGE_CHARS} characters)` },
        { status: 400 },
      );
    }
  }
  if ((mode === "quiz" || mode === "summarize") && !lessonId) {
    return NextResponse.json({ error: "Lesson required" }, { status: 400 });
  }

  if (!isAiAvailable()) {
    return NextResponse.json(
      { error: "Bloom AI is unavailable right now. Please try again later." },
      { status: 503 },
    );
  }

  // Bound AI spend per user (atomic claim in Postgres; see migration 006).
  // Called after the enrolment gate, before any transcript loading or
  // upstream AI call. Fails closed if the quota check is unavailable.
  const userId = user.id;
  async function claimQuota(): Promise<NextResponse | null> {
    const { data: claimed, error: quotaError } = await createAdminClient().rpc(
      "claim_ai_usage",
      {
        p_user_id: userId,
        p_mode: mode,
        p_hourly_limit: quotaLimit("AI_RATE_LIMIT_PER_HOUR", 30),
        p_daily_limit: quotaLimit("AI_RATE_LIMIT_PER_DAY", 100),
      },
    );
    if (quotaError) {
      console.error("AI quota check failed:", quotaError);
      return NextResponse.json(
        { error: "Bloom AI is unavailable right now. Please try again later." },
        { status: 503 },
      );
    }
    if (!claimed) {
      return NextResponse.json(
        { error: "You have reached your Bloom AI limit for now. Please try again later." },
        { status: 429 },
      );
    }
    return null;
  }

  try {
    // Build context based on whether we have a lesson
    let systemPrompt: string;

    if (lessonId) {
      // Lesson-scoped AI
      const { data: lesson } = await supabase
        .from("lessons")
        .select("id, title, description, transcript, module_id, is_free_preview")
        .eq("id", lessonId)
        .single();

      if (!lesson) {
        return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
      }

      const { data: module } = await supabase
        .from("modules")
        .select("id, title, course_id")
        .eq("id", lesson.module_id)
        .single();

      const { data: course } = module
        ? await supabase
            .from("courses")
            .select("id, title")
            .eq("id", module.course_id)
            .single()
        : { data: null };

      // Explicit enrolment gate (RLS already hides non-enrolled lessons,
      // but do not rely on that alone for a paid AI surface).
      if (!lesson.is_free_preview) {
        const allowed = course
          ? await isEnrolledOrAdmin(supabase, user.id, course.id)
          : false;
        if (!allowed) {
          return NextResponse.json(
            { error: "Enrol in this course to use Bloom AI for this lesson." },
            { status: 403 },
          );
        }
      }

      const quotaResponse = await claimQuota();
      if (quotaResponse) return quotaResponse;

      systemPrompt = buildLessonSystemPrompt(
        lesson.title,
        module?.title || "Unknown Module",
        course?.title || "Unknown Course",
        lesson.transcript,
        lesson.description,
      );
    } else {
      // Global Bloom AI — load full course content for enrolled courses
      const { data: enrollments } = await supabase
        .from("enrollments")
        .select("course_id")
        .eq("user_id", user.id)
        .in("status", ["active", "manual"]);

      const enrolledCourseIds = (enrollments || []).map((e) => e.course_id);

      if (enrolledCourseIds.length === 0) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("role")
          .eq("id", user.id)
          .single();
        if (profile?.role !== "admin") {
          return NextResponse.json(
            { error: "Enrol in a course to use Bloom AI." },
            { status: 403 },
          );
        }
      }

      const quotaResponse = await claimQuota();
      if (quotaResponse) return quotaResponse;

      interface CourseContent {
        title: string;
        lessons: { title: string; moduleTitle: string; transcript: string | null; description: string | null }[];
      }

      const courseContents: CourseContent[] = [];

      if (enrolledCourseIds.length > 0) {
        const { data: courses } = await supabase
          .from("courses")
          .select("id, title")
          .in("id", enrolledCourseIds);

        for (const course of courses || []) {
          const { data: modules } = await supabase
            .from("modules")
            .select("id, title, sort_order")
            .eq("course_id", course.id)
            .order("sort_order");

          const moduleIds = (modules || []).map((m) => m.id);
          if (moduleIds.length === 0) {
            courseContents.push({ title: course.title, lessons: [] });
            continue;
          }

          const { data: lessons } = await supabase
            .from("lessons")
            .select("title, description, transcript, module_id, sort_order")
            .in("module_id", moduleIds)
            .order("sort_order");

          const moduleMap = new Map((modules || []).map((m) => [m.id, m.title]));

          courseContents.push({
            title: course.title,
            lessons: (lessons || []).map((l) => ({
              title: l.title,
              moduleTitle: moduleMap.get(l.module_id) || "",
              transcript: l.transcript,
              description: l.description,
            })),
          });
        }
      }

      systemPrompt = buildGlobalSystemPrompt(courseContents);
    }

    // ── Quiz mode: non-streaming JSON ──
    if (mode === "quiz") {
      return await handleQuiz(supabase, user.id, lessonId, systemPrompt);
    }

    // ── Summarize mode ──
    if (mode === "summarize") {
      return await handleStream(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: buildSummarizePrompt() },
        ],
        1000,
        0.3,
        req.signal,
      );
    }

    // ── Chat mode ──

    const userMessage = message as string;

    // Load conversation history if continuing
    let history: ChatMessage[] = [];
    if (conversationId) {
      const { data: conv } = await supabase
        .from("ai_conversations")
        .select("messages")
        .eq("id", conversationId)
        .eq("user_id", user.id)
        .single();

      if (conv?.messages && Array.isArray(conv.messages)) {
        // Never replay stored "system" (or malformed) messages: history is
        // user-writable, so only well-formed user/assistant turns survive.
        history = (conv.messages as unknown[])
          .filter(
            (m): m is ChatMessage =>
              typeof m === "object" &&
              m !== null &&
              ((m as ChatMessage).role === "user" ||
                (m as ChatMessage).role === "assistant") &&
              typeof (m as ChatMessage).content === "string",
          )
          .map((m) => ({
            role: m.role,
            content: m.content.slice(0, MAX_MESSAGE_CHARS),
          }));
      }
    }

    // Build messages array with trimmed history
    const trimmedHistory = trimHistory(history);
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...trimmedHistory,
      { role: "user", content: userMessage },
    ];

    // Stream response and save conversation
    return await handleChatStream(
      supabase,
      user.id,
      lessonId || null,
      conversationId || null,
      messages,
      trimmedHistory,
      userMessage,
      req.signal,
    );
  } catch (err) {
    console.error("AI chat error:", err);
    return NextResponse.json(
      { error: "Bloom AI could not respond. Please try again." },
      { status: 500 },
    );
  }
}

async function isEnrolledOrAdmin(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  courseId: string,
): Promise<boolean> {
  const [{ count }, { data: profile }] = await Promise.all([
    supabase
      .from("enrollments")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("course_id", courseId)
      .in("status", ["active", "manual"]),
    supabase.from("profiles").select("role").eq("id", userId).single(),
  ]);
  return (count ?? 0) > 0 || profile?.role === "admin";
}

async function handleQuiz(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  lessonId: string | undefined,
  systemPrompt: string,
) {
  // Load previously asked questions so we don't repeat
  const previousQuestions: string[] = [];
  if (lessonId) {
    const { data: pastAttempts } = await supabase
      .from("quiz_attempts")
      .select("questions")
      .eq("user_id", userId)
      .eq("lesson_id", lessonId)
      .order("created_at", { ascending: false })
      .limit(10);

    if (pastAttempts) {
      for (const attempt of pastAttempts) {
        const qs = attempt.questions as { question: string }[];
        if (Array.isArray(qs)) {
          previousQuestions.push(...qs.map((q) => q.question));
        }
      }
    }
  }

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: buildQuizPrompt(previousQuestions) },
  ];

  // Try up to 2 times
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await chatCompletion({
      messages,
      maxTokens: 1500,
      temperature: 0.6,
    });

    const questions = repairQuizJson(raw);
    if (questions && questions.length >= 3) {
      // Validate structure
      const valid = questions.every(
        (q: unknown) =>
          typeof q === "object" &&
          q !== null &&
          "question" in q &&
          "options" in q &&
          "correct" in q &&
          "explanation" in q &&
          Array.isArray((q as { options: unknown }).options) &&
          (q as { options: unknown[] }).options.length === 4,
      );

      if (valid) {
        // Save quiz attempt shell (score filled in client-side)
        if (lessonId) {
          await supabase.from("quiz_attempts").insert({
            user_id: userId,
            lesson_id: lessonId,
            questions,
            answers: [],
          });
        }

        return NextResponse.json({ questions: questions.slice(0, 5) });
      }
    }

    // Retry with a nudge
    if (attempt === 0) {
      messages.push({
        role: "assistant",
        content: raw,
      });
      messages.push({
        role: "user",
        content:
          "That wasn't valid JSON. Please respond with ONLY a JSON array of 5 question objects, nothing else.",
      });
    }
  }

  return NextResponse.json(
    { error: "Failed to generate valid quiz. Please try again." },
    { status: 422 },
  );
}

async function handleStream(
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  signal: AbortSignal,
) {
  const upstream = await streamChat({
    messages,
    maxTokens,
    temperature,
    signal,
  });

  // Transform SSE stream to extract content deltas
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          continue;
        }

        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.delta?.content;
          if (content) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ content })}\n\n`,
              ),
            );
          }
        } catch {
          // Skip malformed chunks
        }
      }
    },
  });

  const readable = upstream.pipeThrough(transform);

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

async function handleChatStream(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  lessonId: string | null,
  conversationId: string | null,
  messages: ChatMessage[],
  history: ChatMessage[],
  userMessage: string,
  signal: AbortSignal,
) {
  const upstream = await streamChat({
    messages,
    maxTokens: 2000,
    temperature: 0.7,
    signal,
  });

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let fullResponse = "";

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          continue;
        }

        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.delta?.content;
          if (content) {
            fullResponse += content;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ content })}\n\n`,
              ),
            );
          }
        } catch {
          // Skip malformed chunks
        }
      }
    },
    async flush(controller) {
      // Save conversation after stream completes
      if (fullResponse) {
        const updatedMessages: ChatMessage[] = [
          ...history,
          { role: "user", content: userMessage },
          { role: "assistant", content: fullResponse },
        ];

        if (conversationId) {
          await supabase
            .from("ai_conversations")
            .update({
              messages: updatedMessages,
              updated_at: new Date().toISOString(),
            })
            .eq("id", conversationId)
            .eq("user_id", userId);

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ conversationId })}\n\n`,
            ),
          );
        } else {
          // Create new conversation
          const title =
            userMessage.length > 60
              ? userMessage.slice(0, 57) + "..."
              : userMessage;

          const { data: newConv } = await supabase
            .from("ai_conversations")
            .insert({
              user_id: userId,
              lesson_id: lessonId,
              title,
              messages: updatedMessages,
            })
            .select("id")
            .single();

          if (newConv) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ conversationId: newConv.id })}\n\n`,
              ),
            );
          }
        }
      }
    },
  });

  const readable = upstream.pipeThrough(transform);

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
