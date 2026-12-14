#!/usr/bin/env python3
# SoundHound-style identify: audio file -> Shazam fingerprint -> song (no API key).
# Usage: identify.py <audiofile>  ->  one JSON line on stdout.
import sys, json, asyncio, warnings, os, contextlib
warnings.filterwarnings("ignore")
async def main(path):
    from shazamio import Shazam
    out = await Shazam().recognize(path)
    track = (out or {}).get("track")
    if not track:
        return {"ok": False, "error": "no match"}
    meta = {m.get("title"): m.get("text") for sec in track.get("sections", []) for m in sec.get("metadata", [])}
    hub = track.get("hub") or {}
    apple = None
    with contextlib.suppress(Exception):
        apple = hub["actions"][0]["uri"] if hub.get("actions") else hub["options"][0]["actions"][0]["uri"]
    return {
        "ok": True,
        "title": track.get("title"),
        "artist": track.get("subtitle"),
        "album": meta.get("Album"),
        "released": meta.get("Released"),
        "genre": meta.get("Genre"),
        "art": (track.get("images") or {}).get("coverarthq") or (track.get("images") or {}).get("coverart"),
        "url": track.get("url"),
        "applemusic": apple,
    }
if __name__ == "__main__":
    if len(sys.argv) < 2 or not os.path.isfile(sys.argv[1]):
        print(json.dumps({"ok": False, "error": "usage: identify.py <audiofile>"})); sys.exit(2)
    try:
        res = asyncio.run(main(sys.argv[1]))
    except Exception as e:
        res = {"ok": False, "error": str(e)[:300]}
    # clean stdout (shazamio leaks aiohttp warnings to stderr; keep stdout pure JSON)
    with open(os.devnull, "w") as dn, contextlib.redirect_stderr(dn):
        pass
    sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
