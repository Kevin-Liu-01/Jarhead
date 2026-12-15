import { section } from "@/components/site/sections";
import { COSTS, FOOTER, HANDS, HERO, INSTALL, META, NUMBERS, RAILS, REPO_URL, SAY, SLEEP, THREADS, WAKE } from "@/content/deck";
import { first, from, nth, row } from "@/lib/cut";
import { SITE_URL } from "@/lib/metadata";

export const dynamic = "force-static";

/**
 * /llms.txt (llmstxt.org): what Jarhead is and where the page says each part. Every sentence is a deck string or a cut
 * of one (content/deck.ts), like the page; each section is its h2 and the lead sentence that reads alone.
 */
const SECTIONS: readonly [string, string][] = [
  ["wake", `${WAKE.h2.join(" ")} ${nth(WAKE.lead, 1)}`],
  ["say", `${SAY.h2.join(" ")} ${nth(SAY.lead, 0)}`],
  ["threads", `${THREADS.h2.join(" ")} ${nth(THREADS.lead, 2)}`],
  ["hands", `${HANDS.h2.join(" ")} ${nth(HANDS.lead, 0)}`],
  ["rails", `${RAILS.h2.join(" ")} ${nth(RAILS.lead, 0)} ${first(RAILS.never.line, 1)}`],
  ["sleep", `${SLEEP.h2.join(" ")} ${nth(SLEEP.lead, 2)}`],
  ["numbers", `${NUMBERS.h2.join(" ")} ${nth(NUMBERS.lead, 0)}`],
  ["costs", `${COSTS.h2.join(" ")} ${from(COSTS.lead, 1)}`],
  ["install", `${INSTALL.h2.join(" ")} ${nth(INSTALL.lead, 0)}`],
];

const TEXT = [
  `# ${FOOTER.brand}`,
  "",
  `> ${FOOTER.line1}`,
  "",
  `${HERO.lead} ${META.terms} ${row(FOOTER.disclosures, 1)}`,
  "",
  HERO.figures,
  "",
  "## The page",
  "",
  ...SECTIONS.map(([id, text]) => `- [${section(id).name}](${SITE_URL}/#${id}): ${text}`),
  "",
  "## Install",
  "",
  `    ${INSTALL.code}`,
  "",
  `- [install.sh](${INSTALL.url}): ${first(INSTALL.note, 2)}`,
  `- [Source](${REPO_URL})`,
  "",
].join("\n");

export function GET() {
  return new Response(TEXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
