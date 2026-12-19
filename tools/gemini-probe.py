"""Safe Gemini check. Prints what Google answers to a tiny request, with your key masked.

Run:   python tools/gemini-probe.py [model]      (default model: gemini-3.1-flash-lite)
The key is read from the GEMINI_API_KEY environment variable, or typed at a hidden prompt.
It is never taken from arguments or files, and never printed. Nothing is written to disk.
Paste the printed output back to share it: the first 600 characters of each body only.
"""
import getpass, json, os, re, sys, urllib.error, urllib.request

HOST = "https://generativelanguage.googleapis.com/v1beta"
MODEL = sys.argv[1] if len(sys.argv) > 1 else "gemini-3.1-flash-lite"
KEY = os.environ.get("GEMINI_API_KEY") or getpass.getpass("Gemini key (hidden): ").strip()
if not KEY:
    sys.exit("No key given.")


def mask(text):
    text = text.replace(KEY, "***")
    text = re.sub(r"AIza[\w-]{6,}", "***", text)
    text = re.sub(r"(?i)\b(key|token|secret)=[^\s&\"']+", r"\1=***", text)
    return text


def call(label, url, body, limit=600):
    headers = {"Content-Type": "application/json", "x-goog-api-key": KEY}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    print(f"\n=== {label} (model {MODEL}) ===")
    try:
        res = urllib.request.urlopen(req, timeout=30)
        status, ctype, raw = res.status, res.headers.get("content-type"), res.read(limit)
    except urllib.error.HTTPError as err:
        status, ctype, raw = err.code, err.headers.get("content-type"), err.read(limit)
    except Exception as err:  # network, timeout
        print("failed:", mask(repr(err)))
        return
    print("status:", status)
    print("content-type:", ctype)
    print(f"body (first {limit} bytes):")
    print(mask(raw.decode("utf-8", "replace")))


prompt = "Reply with the single word: ok"
call("generateContent, no stream", f"{HOST}/models/{MODEL}:generateContent", {"contents": [{"role": "user", "parts": [{"text": prompt}]}]})
SCHEMA = {
    "type": "object",
    "properties": {"answer": {"type": "string"}, "confidence": {"type": "string", "enum": ["low", "medium", "high"]}},
    "required": ["answer", "confidence"],
}
call(
    "streamGenerateContent with a JSON schema",
    f"{HOST}/models/{MODEL}:streamGenerateContent?alt=sse",
    {
        "contents": [{"role": "user", "parts": [{"text": "Say hello"}]}],
        "generationConfig": {"responseMimeType": "application/json", "responseSchema": SCHEMA},
    },
    limit=800,
)
call("generateContent, stream", f"{HOST}/models/{MODEL}:streamGenerateContent?alt=sse", {"contents": [{"role": "user", "parts": [{"text": prompt}]}]})
