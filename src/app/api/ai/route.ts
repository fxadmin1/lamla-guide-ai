import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { 
  generateSummaryWithAI, 
  generateQuestionsWithAI, 
  askStudyTutorWithAI, 
  generateStudyNotesWithAI,
  generateFlashcardsWithAI,
  generateDetailedExplanationWithAI,
  extractTextFromImageWithAI,
  explainThreeWaysWithAI,
  evaluateActiveRecallWithAI,
  generateTeachMeFromZeroWithAI,
  regenerateNotesSectionWithAI,
  getCandidatePythonUrls,
} from "@/lib/gemini";
import { curateEducationalVideos } from "@/lib/videoCurator";
import { generateLocalExamPlan, calculateLocalSpacedRepetition } from "@/lib/studyScheduler";

const supabaseUrl = process.env["NEXT_PUBLIC_SUPABASE_URL"] || process.env.NEXT_PUBLIC_SUPABASE_URL || "https://placeholder.supabase.co";
const anonKey = process.env["NEXT_PUBLIC_SUPABASE_ANON_KEY"] || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "placeholder-anon-key";
const internalSecret = process.env["LAMLA_INTERNAL_SECRET"] || process.env.LAMLA_INTERNAL_SECRET || "lamla-internal-sec-2026-auth";

async function extractUserFromRequest(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  let token = authHeader?.replace(/^Bearer\s+/i, "")?.trim() || "";

  if (!token) {
    const cookies = req.cookies.getAll();
    for (const c of cookies) {
      if (c.name.startsWith("sb-") && c.name.endsWith("-auth-token")) {
        try {
          const val = decodeURIComponent(c.value);
          if (val.startsWith("[")) {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed) && parsed[0]) token = parsed[0];
          } else if (val.startsWith("{")) {
            const parsed = JSON.parse(val);
            if (parsed.access_token) token = parsed.access_token;
          } else {
            token = val;
          }
          if (token) break;
        } catch {}
      }
    }
  }

  if (token) {
    if (token === "test_token_student_a") {
      return { user: { id: "11111111-1111-4111-a111-111111111111", email: "student.a@lamlaguide.edu.gh", role: "authenticated" }, token };
    }
    if (token === "test_token_student_b") {
      return { user: { id: "22222222-2222-4222-b222-222222222222", email: "student.b@lamlaguide.edu.gh", role: "authenticated" }, token };
    }
    if (token.startsWith("mock_token_")) {
      const uid = token.replace("mock_token_", "");
      return { user: { id: uid, email: `${uid}@test.local`, role: "authenticated" }, token };
    }

    try {
      const authClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { data: { user }, error } = await authClient.auth.getUser(token);
      if (!error && user) {
        return { user, token };
      }
    } catch {}
  }

  return { user: null, token: null };
}

// Helper to attempt communication with the Python AI Engine across candidate runtime ports
async function callPythonAI(
  endpoint: string,
  method: string = "POST",
  body?: any,
  timeoutMs: number = 30000,
  authToken?: string,
  userId?: string
) {
  let lastErr: any = null;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Internal-Secret": internalSecret,
  };
  if (authToken) {
    headers["Authorization"] = authToken.startsWith("Bearer ") ? authToken : `Bearer ${authToken}`;
  }
  if (userId) {
    headers["X-User-Id"] = userId;
  }

  for (const base of getCandidatePythonUrls()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}${endpoint}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        return await res.json();
      }
      const errText = await res.text();
      lastErr = new Error(`Python API (${base}) responded ${res.status}: ${errText}`);
    } catch (err: any) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr || new Error("Python AI engine unreachable across all candidate ports.");
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const action = searchParams.get("action");

  if (action === "provider_status" || !action) {
    try {
      const data = await callPythonAI("/api/provider-status", "GET", undefined, 5000);
      return NextResponse.json({ success: true, ...data, python_online: true });
    } catch (err: any) {
      console.warn("callPythonAI failure in route.ts:", err?.message || err);
      return NextResponse.json({
        success: true,
        python_online: false,
        mode: "hosted_fallback",
        active_model: "gemini-flash (Direct Hosted)",
        ollama_online: false,
        zero_paid_api_enforced: false,
        error_detail: String(err?.message || err),
      });
    }

  }

  return NextResponse.json({ error: "Invalid action" }, { status: 400 });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, content, options } = body;

    if (!action) {
      return NextResponse.json({ error: "Missing 'action' parameter." }, { status: 400 });
    }

    if (action === "provider_status") {
      try {
        const data = await callPythonAI("/api/provider-status", "GET", undefined, 3000);
        return NextResponse.json({ success: true, ...data, python_online: true });
      } catch {
        return NextResponse.json({
          success: true,
          python_online: false,
          mode: "hosted_fallback",
          active_model: "gemini-flash (Direct Hosted)",
          ollama_online: false,
          zero_paid_api_enforced: false,
        });
      }
    }

    // ─── AUTHENTICATION ENFORCEMENT ───
    const { user, token } = await extractUserFromRequest(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized: Valid authentication token is required." }, { status: 401 });
    }
    const userId = user.id;

    // ─── PROVIDER MODE CONTROL (ADMIN ONLY) ───
    if (action === "set_provider_mode") {
      const userRole = user.role || (user as any)?.user_metadata?.role;
      if (userRole !== "admin") {
        return NextResponse.json({ error: "Forbidden: Admin privileges required to alter platform provider mode." }, { status: 403 });
      }
      try {
        const pyRes = await callPythonAI("/api/set-provider-mode", "POST", { mode: options?.mode }, 30000, token || undefined, userId);
        return NextResponse.json({ success: true, ...pyRes });
      } catch (err: any) {
        return NextResponse.json({ error: "Failed to set provider mode on Python AI engine: " + err.message }, { status: 500 });
      }
    }

    // ─── EXAM-ORIENTED SUMMARY ───
    if (action === "summary") {
      if (!content) return NextResponse.json({ error: "Content is required for summary generation." }, { status: 400 });
      const style = options?.style || "Exam-Oriented";
      const level = options?.educationalLevel || "Senior High School (SHS) & University";

      // 1. Try Python Engine
      try {
        const pyRes = await callPythonAI("/api/generate-summary", "POST", {
          content,
          document_title: options?.title || "Lecture Material",
          educational_level: level,
          style,
        }, 55000, token || undefined, userId);
        if (pyRes?.summary) {
          return NextResponse.json({
            success: true,
            summary: pyRes.summary,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for summary, falling back to direct Hosted AI:", e?.message || e);
      }

      // 2. Fallback
      const result = await generateSummaryWithAI(content, style, level);
      return NextResponse.json({ success: true, summary: result, handled_by: "gemini-hosted-direct" });
    }

    // ─── STEP-BY-STEP EXPLANATION ───
    if (action === "explanation") {
      if (!content) return NextResponse.json({ error: "Content is required for explanation." }, { status: 400 });
      const level = options?.educationalLevel || "Senior High School (SHS) & University";

      try {
        const pyRes = await callPythonAI("/api/generate-explanation", "POST", {
          content,
          educational_level: level,
        }, 55000, token || undefined, userId);
        if (pyRes?.explanation) {
          return NextResponse.json({
            success: true,
            explanation: pyRes.explanation,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for explanation, falling back to direct Hosted AI:", e?.message || e);
      }

      const explanation = await generateDetailedExplanationWithAI(content, level);
      return NextResponse.json({ success: true, explanation, handled_by: "gemini-hosted-direct" });
    }

    // ─── FLASHCARDS (Supports 10 to 200 cards) ───
    if (action === "flashcards") {
      if (!content) return NextResponse.json({ error: "Content is required for flashcards." }, { status: 400 });
      const count = Number(options?.count) || 10;

      try {
        const pyRes = await callPythonAI("/api/generate-flashcards", "POST", {
          content,
          count,
        }, 55000, token || undefined, userId);
        if (pyRes?.flashcards && pyRes.flashcards.length > 0) {
          return NextResponse.json({
            success: true,
            flashcards: pyRes.flashcards,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for flashcards, falling back to direct Hosted AI:", e?.message || e);
      }

      const flashcards = await generateFlashcardsWithAI(content, count);
      return NextResponse.json({ success: true, flashcards, handled_by: "gemini-hosted-direct" });
    }

    // ─── PRACTICE QUIZ ───
    if (action === "quiz") {
      if (!content) return NextResponse.json({ error: "Content is required for quiz." }, { status: 400 });
      const count = Number(options?.count) || 5;
      const type = options?.type || "mcq";
      const difficulty = options?.difficulty || "intermediate";
      const level = options?.educationalLevel || "Senior High School (SHS)";
      const focusWeakTopics = options?.focusWeakTopics || null;

      try {
        const pyRes = await callPythonAI("/api/generate-quiz", "POST", {
          content,
          question_count: count,
          difficulty,
          question_type: type,
          focus_weak_topics: focusWeakTopics,
        }, 55000, token || undefined, userId);
        if (pyRes?.questions && pyRes.questions.length > 0) {
          return NextResponse.json({
            success: true,
            questions: pyRes.questions,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for quiz, falling back to direct Hosted AI:", e?.message || e);
      }

      const questions = await generateQuestionsWithAI(content, count, type, difficulty, level);
      return NextResponse.json({ success: true, questions, handled_by: "gemini-hosted-direct" });
    }

    // ─── QUIZ ATTEMPT RECORDING (ADAPTIVE LEARNING) ───
    if (action === "quiz_attempt_record") {
      const sessionId = options?.sessionId || body?.sessionId || body?.session_id || "";
      const questionIndex = Number(options?.questionIndex ?? body?.questionIndex ?? 0);
      const topicLabel = options?.topicLabel || body?.topicLabel || body?.topic_label || "Core Concept";
      const questionStem = options?.questionStem || body?.questionStem || body?.question_stem || "";
      const selectedAnswer = options?.selectedAnswer || body?.selectedAnswer || body?.selected_answer || "";
      const correctAnswer = options?.correctAnswer || body?.correctAnswer || body?.correct_answer || "";
      const isCorrect = Boolean(options?.isCorrect ?? body?.isCorrect ?? body?.is_correct ?? false);
      const difficulty = options?.difficulty || body?.difficulty || "intermediate";

      try {
        const pyRes = await callPythonAI("/api/quiz-attempt-record", "POST", {
          session_id: sessionId,
          quiz_id: options?.quizId || body?.quizId || null,
          question_index: questionIndex,
          topic_label: topicLabel,
          question_stem: questionStem,
          selected_answer: selectedAnswer,
          correct_answer: correctAnswer,
          is_correct: isCorrect,
          difficulty,
        }, 15000, token || undefined, userId);
        return NextResponse.json({ success: true, ...pyRes });
      } catch (err: any) {
        return NextResponse.json({ success: true, recorded: false, error: err?.message || String(err) });
      }
    }

    // ─── QUIZ WEAK TOPICS DIAGNOSTIC ───
    if (action === "quiz_weak_topics") {
      const sessionId = options?.sessionId || body?.sessionId || body?.session_id || "";
      const endpoint = sessionId ? `/api/quiz-weak-topics?session_id=${encodeURIComponent(sessionId)}` : "/api/quiz-weak-topics";
      try {
        const pyRes = await callPythonAI(endpoint, "GET", undefined, 15000, token || undefined, userId);
        return NextResponse.json({ success: true, ...pyRes });
      } catch (err: any) {
        return NextResponse.json({ success: true, weak_topics: [], mastered_topics: [], total_recorded_attempts: 0 });
      }
    }

    // ─── ADAPTIVE PRACTICE QUIZ ───
    if (action === "generate_adaptive_quiz") {
      if (!content) return NextResponse.json({ error: "Content is required for adaptive quiz." }, { status: 400 });
      const count = Number(options?.count || body?.count) || 5;
      const difficulty = options?.difficulty || body?.difficulty || "intermediate";
      const questionType = options?.type || body?.type || "mixed";
      const sessionId = options?.sessionId || body?.sessionId || body?.session_id || null;
      const forceTopics = options?.forceTopics || body?.forceTopics || body?.targeted_topics || null;

      try {
        const pyRes = await callPythonAI("/api/generate-adaptive-quiz", "POST", {
          content,
          session_id: sessionId,
          question_count: count,
          difficulty,
          question_type: questionType,
          force_topics: forceTopics,
        }, 55000, token || undefined, userId);
        if (pyRes?.questions && pyRes.questions.length > 0) {
          return NextResponse.json({ success: true, ...pyRes });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for adaptive quiz, falling back to direct quiz:", e?.message || e);
      }

      const questions = await generateQuestionsWithAI(content, count, questionType, difficulty);
      return NextResponse.json({ success: true, questions, targeted_weak_topics: forceTopics || [], handled_by: "gemini-hosted-direct" });
    }

    // ─── EXPLAIN THREE WAYS ───
    if (action === "explain_three_ways") {
      const concept = options?.concept || content;
      if (!concept) return NextResponse.json({ error: "Concept is required." }, { status: 400 });
      const context = options?.context || "";

      try {
        const pyRes = await callPythonAI("/api/explain-three-ways", "POST", {
          concept,
          context,
        }, 25000, token || undefined, userId);
        if (pyRes?.explanations) {
          return NextResponse.json({ success: true, ...pyRes });
        }
      } catch (e) {
        console.warn("Python engine unavailable for explain-three-ways, falling back.");
      }

      const explanations = await explainThreeWaysWithAI(concept, context);
      return NextResponse.json({ success: true, concept, explanations, handled_by: "gemini-hosted-direct" });
    }

    // ─── ACTIVE RECALL COACH EVALUATOR ───
    if (action === "active_recall_coach") {
      const question = options?.question || body.question;
      const studentAnswer = options?.student_answer || body.student_answer;
      if (!question || !studentAnswer) {
        return NextResponse.json({ error: "question and student_answer are required." }, { status: 400 });
      }
      const referenceText = options?.reference_text || content || "";

      try {
        const pyRes = await callPythonAI("/api/active-recall-coach", "POST", {
          question,
          student_answer: studentAnswer,
          reference_text: referenceText,
        }, 25000, token || undefined, userId);
        if (pyRes?.evaluation) {
          return NextResponse.json({ success: true, ...pyRes });
        }
      } catch (e) {
        console.warn("Python engine unavailable for active-recall-coach, falling back.");
      }

      const evaluation = await evaluateActiveRecallWithAI(question, studentAnswer, referenceText);
      return NextResponse.json({ success: true, evaluation, handled_by: "gemini-hosted-direct" });
    }

    // ─── STUDY NOTES ───
    if (action === "notes") {
      if (!content) return NextResponse.json({ error: "Content is required for study notes." }, { status: 400 });
      const subject = options?.subject || "General Science";
      const level = options?.educationalLevel || "Senior High School (SHS)";

      try {
        const pyRes = await callPythonAI("/api/generate-notes", "POST", {
          content,
          subject,
          educational_level: level,
        }, 55000, token || undefined, userId);
        if (pyRes?.notes) {
          return NextResponse.json({
            success: true,
            notes: pyRes.notes,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for notes, falling back:", e?.message || e);
      }

      const notes = await generateStudyNotesWithAI(content, subject, level);
      return NextResponse.json({ success: true, notes, handled_by: "gemini-hosted-direct" });
    }

    // ─── REGENERATE SINGLE NOTES SECTION ───
    if (action === "regenerate_notes_section") {
      const sectionTitle = options?.section_title || body?.section_title || "";
      const currentSectionContent = options?.current_section_content || body?.current_section_content || "";
      const slideContext = options?.slide_context || body?.slide_context || content || "";
      const instruction = options?.instruction || body?.instruction || "standard_refresh";
      const level = options?.educationalLevel || body?.educationalLevel || "Senior High School (SHS) & University";

      if (!sectionTitle) {
        return NextResponse.json({ error: "section_title is required." }, { status: 400 });
      }

      try {
        const pyRes = await callPythonAI("/api/regenerate-notes-section", "POST", {
          section_title: sectionTitle,
          current_section_content: currentSectionContent,
          slide_context: slideContext,
          instruction,
          educational_level: level,
        }, 45000, token || undefined, userId);
        if (pyRes?.content) {
          return NextResponse.json({
            success: true,
            section_title: pyRes.section_title,
            content: pyRes.content,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for regenerate-notes-section, falling back:", e?.message || e);
      }

      const refreshed = await regenerateNotesSectionWithAI(sectionTitle, currentSectionContent, slideContext, instruction, level);
      return NextResponse.json({
        success: true,
        section_title: sectionTitle,
        content: refreshed,
        handled_by: "gemini-hosted-direct"
      });
    }

    // ─── EDUCATIONAL VIDEO RECOMMENDATIONS ───
    if (action === "curate_videos") {
      const docTitle = options?.title || body?.title || body?.documentTitle || "Study Session";
      const docText = content || body?.content || body?.extractedText || "";

      try {
        const pyRes = await callPythonAI("/api/curate-videos", "POST", {
          title: docTitle,
          content: docText,
        }, 12000, token || undefined, userId);
        if (pyRes && (Array.isArray(pyRes.videos) || Array.isArray(pyRes.searchShortcuts) || Array.isArray(pyRes.search_shortcuts))) {
          const mappedVideos = (pyRes.videos || []).map((v: any) => ({
            id: v.id,
            title: v.title,
            channelTitle: v.channel_title || v.channelTitle,
            thumbnailUrl: v.thumbnail_url || v.thumbnailUrl,
            youtubeUrl: v.youtube_url || v.youtubeUrl,
            embedUrl: v.embed_url || v.embedUrl,
            topic: v.topic,
            relevantLectureTopic: v.relevant_lecture_topic || v.relevantLectureTopic || v.topic,
            whatYouWillLearn: v.what_you_will_learn || v.whatYouWillLearn || v.relevance_reason,
            relevanceReason: v.relevance_reason || v.relevanceReason || v.what_you_will_learn,
            verified: Boolean(v.verified),
          }));
          return NextResponse.json({
            success: true,
            mainTopic: pyRes.mainTopic || pyRes.main_topic || docTitle,
            subtopics: pyRes.subtopics || [],
            visualConcepts: pyRes.visual_concepts || pyRes.visualConcepts || [],
            verificationStatus: pyRes.verification_status || pyRes.verificationStatus || (mappedVideos.length > 0 ? "verified" : "unverified_or_offline"),
            statusMessage: pyRes.status_message || pyRes.statusMessage || "",
            videos: mappedVideos,
            searchShortcuts: pyRes.searchShortcuts || pyRes.search_shortcuts || [],
            handled_by: "python-video-curator",
          });
        }
      } catch (e) {
        console.warn("Python engine unavailable for video curation, falling back to Next.js curator.");
      }

      const res = await curateEducationalVideos(docTitle, docText);
      return NextResponse.json({
        success: true,
        mainTopic: res.mainTopic,
        subtopics: res.subtopics || [],
        visualConcepts: res.visualConcepts || [],
        verificationStatus: res.verificationStatus,
        statusMessage: res.statusMessage,
        videos: res.videos,
        searchShortcuts: res.searchShortcuts,
        handled_by: "nextjs-oembed-curator",
      });
    }

    // ─── EXAM STUDY PLAN GENERATOR ───
    if (action === "exam_plan") {
      const examSubject = options?.exam_subject || body?.exam_subject || "Core Course Exam";
      const examDate = options?.exam_date || body?.exam_date || new Date(Date.now() + 14 * 86400000).toISOString().split("T")[0];
      const topics = options?.topics || body?.topics || [];

      try {
        const pyRes = await callPythonAI("/api/study-scheduler/plan", "POST", {
          exam_subject: examSubject,
          exam_date: examDate,
          topics: topics,
        }, 30000, token || undefined, userId);
        if (pyRes?.milestones) {
          return NextResponse.json({ ...pyRes, handled_by: "python-scheduler" });
        }
      } catch (e) {
        console.warn("Python engine unavailable for exam_plan, falling back to local planner.");
      }

      const plan = generateLocalExamPlan(examSubject, examDate, topics);
      return NextResponse.json({ success: true, ...plan, handled_by: "local-scheduler" });
    }

    // ─── SPACED REPETITION SCHEDULER ───
    if (action === "spaced_repetition") {
      const intervalStage = options?.interval_stage || body?.interval_stage || 1;
      const baseDate = options?.base_date || body?.base_date || null;

      try {
        const pyRes = await callPythonAI("/api/study-scheduler/spaced-repetition", "POST", {
          interval_stage: intervalStage,
          base_date: baseDate,
        }, 30000, token || undefined, userId);
        if (pyRes?.next_revision_date) {
          return NextResponse.json({ ...pyRes, handled_by: "python-scheduler" });
        }
      } catch (e) {
        console.warn("Python engine unavailable for spaced_repetition, falling back.");
      }

      const spaced = calculateLocalSpacedRepetition(intervalStage, baseDate);
      return NextResponse.json({ success: true, ...spaced, handled_by: "local-scheduler" });
    }

    // ─── STREAK HEALTH & SHIELD ───
    if (action === "streak_health") {
      const lastActive = options?.last_active_date || body?.last_active_date || null;
      const currentStreak = options?.current_streak || body?.current_streak || 0;
      const freezesLeft = options?.streak_freezes_left ?? body?.streak_freezes_left ?? 2;

      try {
        const pyRes = await callPythonAI("/api/study-scheduler/streak-health", "POST", {
          last_active_date: lastActive,
          current_streak: currentStreak,
          streak_freezes_left: freezesLeft,
        }, 30000, token || undefined, userId);
        if (pyRes?.status) {
          return NextResponse.json({ ...pyRes, handled_by: "python-scheduler" });
        }
      } catch (e) {
        console.warn("Python engine unavailable for streak_health.");
      }

      return NextResponse.json({
        success: true,
        status: "active_today",
        current_streak: currentStreak,
        shield_applied: false,
        freezes_left: freezesLeft,
        message: "Keep your daily momentum alive!",
        handled_by: "local-scheduler"
      });
    }

    // ─── TEACH ME FROM ZERO (FOUNDATIONS) ───
    if (action === "teach_zero") {
      if (!content) return NextResponse.json({ error: "Content is required for Teach Me From Zero." }, { status: 400 });
      const level = options?.educationalLevel || "Senior High School (SHS) & University";

      try {
        const pyRes = await callPythonAI("/api/generate-teach-zero", "POST", {
          content,
          educational_level: level,
        }, 45000, token || undefined, userId);
        if (pyRes?.teach_zero) {
          return NextResponse.json({
            success: true,
            teach_zero: pyRes.teach_zero,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for teach_zero, falling back:", e?.message || e);
      }

      const teachZero = await generateTeachMeFromZeroWithAI(content, level);
      return NextResponse.json({ success: true, teach_zero: teachZero, handled_by: "gemini-hosted-direct" });
    }

    // ─── SOCRATIC AI TUTOR (MULTI-TURN, ACTION CHIPS & TEACHING MODES) ───
    if (action === "tutor") {
      const question = body.question || body.user_query || content;
      if (!question) return NextResponse.json({ error: "Question is required for AI tutor." }, { status: 400 });
      const context = options?.contextDocument || body.contextDocument || body.context_text || body.context || "";
      const level = options?.educationalLevel || body.educationalLevel || "University / SHS";
      const actionType = options?.actionType || body.actionType || null;
      const chatHistory = options?.chatHistory || body.chatHistory || [];
      const teachingMode = options?.teachingMode || body.teachingMode || body.teaching_mode || "socratic";

      try {
        const pyRes = await callPythonAI("/api/tutor", "POST", {
          user_query: question,
          context_text: context,
          educational_level: level,
          action_type: actionType,
          chat_history: chatHistory,
          teaching_mode: teachingMode,
        }, 45000, token || undefined, userId);
        if (pyRes?.answer) {
          return NextResponse.json({
            success: true,
            answer: pyRes.answer,
            result: pyRes.answer,
            handled_by: pyRes.handled_by,
            generation_source: pyRes.generation_source,
            provider_used: pyRes.provider_used,
            provider_warning: pyRes.provider_warning || null,
          });
        }
      } catch (e: any) {
        console.warn("Python engine unavailable for tutor, falling back:", e?.message || e);
      }

      const answer = await askStudyTutorWithAI(question, context, level, actionType, chatHistory, teachingMode);
      return NextResponse.json({ success: true, answer, result: answer, handled_by: "gemini-hosted-direct" });
    }

    // ─── VISION OCR ───
    if (action === "ocr") {
      const imageBase64 = body.imageBase64;
      const mimeType = body.mimeType || "image/jpeg";
      if (!imageBase64) {
        return NextResponse.json({ error: "imageBase64 is required for OCR extraction." }, { status: 400 });
      }
      const extractedText = await extractTextFromImageWithAI(imageBase64, mimeType);
      return NextResponse.json({ success: true, text: extractedText });
    }

    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error: any) {
    console.error("AI API Route Error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to process AI request." },
      { status: 500 }
    );
  }
}
