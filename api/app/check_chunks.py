"""Check that every chunk's heading label is true: each heading that governs any
part of the chunk's text must sit at or below the chunk's heading path.

    docker compose exec api python -m app.check_chunks [--chunker heading|fixed]

Runs the chunker over the corpus in memory (no index, no model calls)."""
import argparse
from pathlib import Path

from .config import DEFAULT_CONFIG, SETTINGS
from .stages import HeadingAwareChunker, MarkdownParser, make_chunker


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chunker", default=DEFAULT_CONFIG.chunker)
    args = ap.parse_args()
    cfg = DEFAULT_CONFIG.with_overrides(chunker=args.chunker)
    chunker, parser = make_chunker(cfg), MarkdownParser()
    sectioner = HeadingAwareChunker(cfg.chunk_chars, cfg.chunk_overlap)  # for the true section map

    total, wrong, examples, sizes = 0, 0, [], []
    for f in sorted(Path(SETTINGS.corpus_dir).glob("*.md")):
        doc = parser.parse(f)
        sections = sectioner._sections(doc.content)
        for c in chunker.chunk(doc):
            total += 1
            sizes.append(len(c.text))
            label = tuple(p for p in c.heading.split(" › ") if p) if c.heading else ()
            # sections whose text overlaps the chunk's non-whitespace span
            text_start = c.char_start + (len(doc.content[c.char_start:c.char_end]) -
                                         len(doc.content[c.char_start:c.char_end].lstrip()))
            governing = [p for s, e, p in sections if s < c.char_end and e > text_start]
            if any(p[:len(label)] != label for p in governing):
                wrong += 1
                if len(examples) < 5:
                    bad = next(p for p in governing if p[:len(label)] != label)
                    examples.append(f"  {doc.slug} chunk {c.ord}: labelled {' › '.join(label) or '(none)'!r}, "
                                    f"but contains text under {' › '.join(bad)!r}")
    sizes.sort()
    print(f"chunker={cfg.chunker} size={cfg.chunk_chars} overlap={cfg.chunk_overlap}")
    print(f"chunks={total}  median={sizes[len(sizes)//2]} chars  max={sizes[-1]}  "
          f"under 200 chars={sum(s < 200 for s in sizes)}")
    print(f"mislabelled chunks: {wrong} of {total} ({wrong/total:.0%})")
    print("\n".join(examples))
    raise SystemExit(1 if wrong and cfg.chunker == "heading" else 0)


if __name__ == "__main__":
    main()
