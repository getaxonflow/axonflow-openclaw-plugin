"""A deterministic local model server for the runtime e2e tests.

It speaks the OpenAI chat-completions protocol, so a real OpenClaw host can use
it as its model provider with no network and no paid model. It is the MODEL in
these tests, never AxonFlow: the plugin behaviour under test runs unmodified.

The scenario file is a JSON list of tool calls. For each request the server
counts the tool results already in the conversation; while there are fewer
than the list holds it answers with the next tool call, then with a fixed
final text. Usage: local-model.py <port-file> <scenario.json> <request-log>
"""
import http.server, json, sys, time, os
port_file, scenario_path, req_log = sys.argv[1], sys.argv[2], sys.argv[3]

def reply_for(body):
    calls = json.load(open(scenario_path))
    msgs = body.get("messages", [])
    done = sum(1 for m in msgs if m.get("role") == "tool")
    if done < len(calls):
        c = calls[done]
        return {"tool": {"id": "call_%d_%d" % (done, int(time.time()*1000) % 100000), "name": c["name"], "arguments": json.dumps(c["arguments"])}}
    return {"text": "FINAL: done after %d tool result(s)." % done}

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _json(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code)
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            return self._json(200, {"object": "list", "data": [{"id": "local-model", "object": "model"}]})
        self._json(404, {})
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); raw = self.rfile.read(n)
        try: body = json.loads(raw or b"{}")
        except Exception: body = {}
        with open(req_log, "a") as f: f.write(json.dumps({"path": self.path, "body": body}) + "\n")
        if not self.path.rstrip("/").endswith("/chat/completions"):
            return self._json(404, {"error": "unsupported " + self.path})
        r = reply_for(body); created = int(time.time()); mid = "chatcmpl-local"
        if r.get("tool"):
            t = r["tool"]
            msg = {"role": "assistant", "content": None, "tool_calls": [{"id": t["id"], "type": "function", "function": {"name": t["name"], "arguments": t["arguments"]}}]}
            finish = "tool_calls"
        else:
            msg = {"role": "assistant", "content": r["text"]}; finish = "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        if body.get("stream"):
            self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.send_header("Cache-Control", "no-cache"); self.end_headers()
            def ev(o): self.wfile.write(("data: " + json.dumps(o) + "\n\n").encode()); self.wfile.flush()
            base = {"id": mid, "object": "chat.completion.chunk", "created": created, "model": body.get("model", "local-model")}
            if r.get("tool"):
                t = r["tool"]
                ev({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [{"index": 0, "id": t["id"], "type": "function", "function": {"name": t["name"], "arguments": ""}}]}, "finish_reason": None}]})
                ev({**base, "choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": t["arguments"]}}]}, "finish_reason": None}]})
            else:
                ev({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": r["text"]}, "finish_reason": None}]})
            ev({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage})
            self.wfile.write(b"data: [DONE]\n\n"); self.wfile.flush(); return
        self._json(200, {"id": mid, "object": "chat.completion", "created": created, "model": body.get("model", "local-model"), "choices": [{"index": 0, "message": msg, "finish_reason": finish}], "usage": usage})

s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(s.server_address[1])); s.serve_forever()
