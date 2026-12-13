#!/usr/bin/env python3
"""Chatterbox Multilingual v3 (HF Space) ile Turkce TTS.

Kullanim: chatterbox_tts.py "<metin>"
Basari: stdout'a uretilen wav dosyasinin yolunu yazar, exit 0.
Hata: stderr'e yazar, exit != 0. Cagiran taraf (whatsapp-tts.ts) bunu
best-effort kabul edip basarisizlikta duz metne dusuyor.

Chatterbox'in kendi klonlama ozelligi bozuk (custom reference'i yok sayip
hep varsayilan tr_m.flac'a dusuyor, 2026-07-21 dogrulandi). Cozum: hazir
kadin referansini (en_f1.flac) verip dil olarak "tr" secmek dogal Turkce sentez uretir.
sesli olarak onaylandi ("ses iyi bu seferki").
"""
import os
import sys
from pathlib import Path
from urllib.request import urlretrieve

REF_URL = "https://storage.googleapis.com/chatterbox-demo-samples/mtl_prompts/en_f1.flac"
REF_CACHE = Path.home() / ".svelka" / "whatsapp" / "tts_ref_female.flac"
MAX_CHARS = 300


def ensure_reference() -> str:
    REF_CACHE.parent.mkdir(parents=True, exist_ok=True)
    if not REF_CACHE.exists() or REF_CACHE.stat().st_size == 0:
        urlretrieve(REF_URL, REF_CACHE)
    return str(REF_CACHE)


def main() -> int:
    if len(sys.argv) < 2:
        print("kullanim: chatterbox_tts.py <metin>", file=sys.stderr)
        return 1
    text = sys.argv[1].strip()
    if not text:
        print("bos metin", file=sys.stderr)
        return 1
    if len(text) > MAX_CHARS:
        print(f"metin cok uzun ({len(text)} > {MAX_CHARS})", file=sys.stderr)
        return 1

    token = os.environ.get("HF_TOKEN")
    if not token:
        print("HF_TOKEN tanimli degil", file=sys.stderr)
        return 1

    from gradio_client import Client, handle_file

    ref_path = ensure_reference()
    client = Client("ResembleAI/Chatterbox-Multilingual-TTS-V3", token=token)
    result = client.predict(
        text_input=text,
        audio_prompt_path_input=handle_file(ref_path),
        language_id_input="tr",
        exaggeration_input=0.5,
        temperature_input=0.8,
        seed_num_input=0,
        cfgw_input=0.5,
        api_name="/generate_tts_audio",
    )
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
