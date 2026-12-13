#!/usr/bin/env python3
# Local free EN->TR machine translation for /subtitle, via Helsinki-NLP Opus-MT
# (a translation-trained seq2seq model, NOT an instruction LLM). Subprocess design
# mirrors whisper: read input lines on stdin (one cue's text per line), emit the
# Turkish translation on stdout, one line per input line, same order. Timings stay
# on the TS side; this only transforms text. CPU-only, no network at run time once
# the model is cached.
#
# Usage:
#   echo "Hello world" | python3 mt_translate.py
#   python3 mt_translate.py < cues.txt > cues.tr.txt
#   MT_MODEL=Helsinki-NLP/opus-mt-tc-big-en-tr python3 mt_translate.py
#
# Protocol: blank input lines are preserved as blank output lines (so cue index
# alignment never drifts). Errors go to stderr; exit non-zero on hard failure.

import os
import sys

MODEL = os.environ.get("MT_MODEL", "Helsinki-NLP/opus-mt-tc-big-en-tr")
BATCH = int(os.environ.get("MT_BATCH", "16"))


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def main() -> int:
    try:
        from transformers import MarianMTModel, MarianTokenizer
    except Exception as e:  # pragma: no cover - env guard
        log(f"mt_translate: transformers import failed: {e}")
        return 3

    lines = sys.stdin.read().split("\n")
    # Drop a single trailing empty element from a final newline so we don't emit a
    # spurious extra blank line.
    if lines and lines[-1] == "":
        lines = lines[:-1]

    log(f"mt_translate: loading {MODEL} (first run downloads it)…")
    try:
        tok = MarianTokenizer.from_pretrained(MODEL)
        model = MarianMTModel.from_pretrained(MODEL)
    except Exception as e:
        log(f"mt_translate: model load failed: {e}")
        return 4
    model.eval()

    # Translate only the non-empty lines (batched), then stitch back so blank cues
    # map to blank outputs and order is preserved 1:1.
    idx_nonempty = [i for i, ln in enumerate(lines) if ln.strip()]
    out = list(lines)  # start as copy; blanks stay blank
    try:
        import torch

        with torch.no_grad():
            for b in range(0, len(idx_nonempty), BATCH):
                chunk_idx = idx_nonempty[b : b + BATCH]
                src = [lines[i] for i in chunk_idx]
                enc = tok(src, return_tensors="pt", padding=True, truncation=True)
                gen = model.generate(**enc, max_length=512, num_beams=4)
                dec = tok.batch_decode(gen, skip_special_tokens=True)
                for i, t in zip(chunk_idx, dec):
                    out[i] = t
                log(f"mt_translate: {min(b + BATCH, len(idx_nonempty))}/{len(idx_nonempty)} cues")
    except Exception as e:
        log(f"mt_translate: translation failed: {e}")
        return 5

    sys.stdout.write("\n".join(out) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
