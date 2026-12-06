/**
 * markdown.ts — the call write-ups, ported from main.py.
 *
 * Two documents come out of a call: the session record (what the rep
 * exports or pastes somewhere) and the teaching record (what the knowledge
 * base learns from). Keeping them as markdown means a call still produces a
 * real file you can drag into Obsidian or a ticket.
 */

export interface Entry {
  id: string;
  ord: number;
  asked_at: string;
  question: string;
  answer: string;
  sources: string[];
  grade: string | null;
  correction: string;
  is_gap: number;
  is_partial: number;
}

export interface Session {
  id: string;
  name: string;
  customer: string;
  status: string;
  transcript: string;
  sfdc: string;
  email: string;
  started_at: string;
  saved_at: string | null;
}

const NAME_NOISE = new Set([
  "a", "an", "the", "is", "are", "do", "does", "did", "how", "what",
  "why", "when", "where", "who", "can", "could", "would", "should",
  "will", "to", "of", "for", "in", "on", "with", "and", "or", "we",
  "you", "i", "it", "this", "that",
]);

/** Name a call after its first question, the way the local app did. */
export function nameFromQuestion(question: string): string {
  const words = question.match(/[A-Za-z0-9'’-]+/g) ?? [];
  const kept = words.filter((w) => !NAME_NOISE.has(w.toLowerCase()));
  let topic = kept.slice(0, 7).join(" ").trim();
  if (!topic) topic = question.trim().slice(0, 40) || "Live call";
  return topic.charAt(0).toUpperCase() + topic.slice(1);
}

/**
 * Did the model tell us it couldn't answer from the documents?
 *
 * The live prompt defines two different admissions, and conflating them
 * ruins the Gaps screen. "Not in your docs — flag it for follow-up" means
 * the sources said nothing useful: a real gap. "Not in your docs: <the
 * specific thing>" is a caveat appended to an otherwise good answer, and
 * the richer the corpus the more often a good answer carries one. Treating
 * every caveat as a gap files answered questions as things to go and learn,
 * and the list stops being worth reading.
 *
 * These phrases are mandated by the live prompt. Change the prompt and
 * change these.
 */
export function looksLikeAGap(answer: string): boolean {
  return (answer || "").toLowerCase().includes("flag it for follow-up");
}

/** An answer that covered part of the question and said what it couldn't. */
export function looksPartlyCovered(answer: string): boolean {
  const low = (answer || "").toLowerCase();
  return low.includes("not in your docs") && !looksLikeAGap(answer);
}

function started(session: Session): string {
  const d = new Date(session.started_at);
  return Number.isNaN(d.getTime())
    ? session.started_at
    : d.toLocaleString("en-GB", {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      });
}

export function formatSessionMarkdown(session: Session, entries: Entry[], customer = ""): string {
  const lines: string[] = [
    `# Live call — ${session.name}`,
    "",
    `**Customer:** ${customer || session.customer || "not recorded"}  `,
    `**Started:** ${started(session)}  `,
    `**Questions asked:** ${entries.length}`,
    "",
    "> Answers below were generated during the call from the Duo document " +
      "set and knowledge base. They are working notes, not verified fact — " +
      "check anything before it reaches a customer in writing.",
    "",
    "## Questions asked",
    "",
  ];

  entries.forEach((e, i) => lines.push(`${i + 1}. ${e.question}`));

  if (session.transcript) {
    lines.push("", "## Call notes / transcript", "", session.transcript);
  }
  if (session.sfdc) {
    lines.push("", "## Salesforce entry (draft — not logged)", "", "```", session.sfdc, "```");
  }

  lines.push("", "## Full exchange", "");
  for (const e of entries) {
    lines.push(`### ${e.asked_at} — ${e.question}`, "", e.answer);
    if (e.sources.length) lines.push("", `*Sources: ${e.sources.join(", ")}*`);
    if (e.grade) lines.push(`*Rep's grade: ${e.grade}*`);
    if (e.correction) lines.push(`*Correction: ${e.correction}*`);
    lines.push("");
  }

  return lines.join("\n");
}

export function formatTeachingMarkdown(
  session: Session,
  entries: Entry[],
  customer: string,
  callNumber: number,
): string {
  const graded = entries.filter((e) => e.grade);
  const good = graded.filter((e) => e.grade === "good");
  const bad = graded.filter((e) => e.grade === "wrong");
  const gaps = entries.filter((e) => e.is_gap || looksLikeAGap(e.answer));

  const lines: string[] = [
    `# Teaching record — ${customer || "unassigned"} — call ${callNumber}`,
    "",
    `**Call:** ${session.name}  `,
    `**Date:** ${new Date().toISOString().slice(0, 10)}  `,
    `**Questions:** ${entries.length}  `,
    `**Graded:** ${graded.length} (${good.length} good, ${bad.length} wrong)  `,
    `**Knowledge gaps:** ${gaps.length}`,
    "",
  ];

  if (gaps.length) {
    lines.push("## Knowledge gaps", "", ...gaps.map((e) => `- ${e.question}`), "");
  }
  if (bad.length) {
    lines.push("## Wrong answers and what the right one was", "");
    for (const e of bad) {
      lines.push(
        `**Q:** ${e.question}`, "",
        `**It said:** ${e.answer}`, "",
        `**Correct answer:** ${e.correction || "[not filled in]"}`, "", "---", "",
      );
    }
  }
  if (good.length) {
    lines.push("## Confirmed good answers", "");
    for (const e of good) {
      lines.push(`**Q:** ${e.question}`, "", e.answer, "");
      if (e.correction) lines.push(`*Note: ${e.correction}*`, "");
      lines.push("---", "");
    }
  }
  const ungraded = entries.filter((e) => !e.grade);
  if (ungraded.length) {
    lines.push("## Ungraded", "");
    for (const e of ungraded) {
      lines.push(
        `**Q:** ${e.question}`, "", e.answer, "",
        `*Sources: ${e.sources.join(", ") || "none"}*`, "", "---", "",
      );
    }
  }
  if (session.transcript) {
    lines.push("## Call notes / transcript supplied after the call", "", session.transcript, "");
  }

  return lines.join("\n");
}

/** The one-line customer summary live mode uses, from ai.short_profile. */
export function shortProfile(profile: {
  name?: string;
  industry?: string;
  deal_stage?: string;
  pain_points?: string;
} | null): string {
  if (!profile) return "No customer selected.";
  const bits = [profile.name || "unknown company", profile.industry || "", profile.deal_stage || ""];
  let line = bits.filter(Boolean).join(" · ");
  const pain = (profile.pain_points || "").trim();
  if (pain) line += ` · pain: ${pain.slice(0, 200)}`;
  return line;
}

/** The fuller profile the Salesforce and email prompts get, from ai.format_profile. */
export function formatProfile(
  profile: {
    name?: string;
    industry?: string;
    deal_stage?: string;
    pain_points?: string;
    notes?: string;
  } | null,
  priorCalls: { date: string; output: string }[] = [],
): string {
  if (!profile) return "No customer profile on file.";
  const lines = [
    `Company: ${profile.name || "unknown"}`,
    `Industry: ${profile.industry || "not recorded"}`,
    `Deal stage: ${profile.deal_stage || "not recorded"}`,
    `Known pain points: ${profile.pain_points || "not recorded"}`,
  ];
  if (profile.notes) lines.push(`Other notes: ${profile.notes}`);

  if (priorCalls.length) {
    const last = priorCalls[priorCalls.length - 1];
    lines.push(
      "",
      `Previous calls on file: ${priorCalls.length}`,
      `Most recent (${last.date || "undated"}):`,
      // 1200 characters is enough for continuity without sending the whole
      // deal history on every request.
      (last.output || "").slice(0, 1200),
    );
  }
  return lines.join("\n");
}
