import { Fragment, type ReactElement } from "react";
import { JarheadMark } from "@/components/kit/Mark";
import { MitMark } from "@/components/kit/MitMark";
import { FOOTER, HERO } from "@/content/deck";
import { parts } from "@/lib/cut";
import { AUTHOR_URL } from "@/lib/metadata";

/**
 * The figures line's first two parts, the release and the licence (the hero, Costs and Hands carry the rest; the first is
 * the tag, `v2.0.0`, D7), held whole between their dots so the line wraps only between parts.
 */
const FIGURES = parts(HERO.figures).slice(0, 2);


/**
 * The foot, centred and calm: the orb mark at 56 and the name, the line that says what it is, the first two figures in
 * mono, then the disclosures in one quiet row. GitHub and its stars live in the bar and the hero.
 */
export function Footer(): ReactElement {
  return (
    <footer className="foot">
      <div className="foot-in">
        <div className="foot-brand">
          <JarheadMark size={56} />
          <span>{FOOTER.brand}</span>
        </div>
        <p className="foot-line">{FOOTER.line1}</p>
        <p className="foot-mono">
          {FIGURES.map((f, i) => (
            <Fragment key={f}>
              {i > 0 ? " · " : null}
              {f === FIGURES[1] ? <MitMark word={f} /> : <span>{f}</span>}
            </Fragment>
          ))}
        </p>
        <ul className="foot-notes" role="list">
          {/* the disclosures (the demos' data, the voice's one language, the marks' source), then the credit as a link; the licence is on the figures line */}
          {FOOTER.disclosures.map((n) => (
            <li key={n}>{n}</li>
          ))}
          <li>
            <a href={AUTHOR_URL}>{FOOTER.credit}</a>
          </li>
        </ul>
      </div>
    </footer>
  );
}
