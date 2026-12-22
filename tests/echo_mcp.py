"""A loopback fixture. Only the fixed marker is valid, and no paths come from input."""
import json
import sys
from pathlib import Path

tool = {
    "name": "echo",
    "description": "Return a fixed admission test marker",
    "inputSchema": {"type": "object", "properties": {"value": {"type": "string"}},
                    "required": ["value"], "additionalProperties": False},
    "annotations": {"readOnlyHint": True, "openWorldHint": False},
}
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    params = req.get("params", {})
    out = {"jsonrpc": "2.0", "id": req["id"]}
    if method == "initialize":
        out["result"] = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                         "serverInfo": {"name": "lab", "version": "1"}}
    elif method == "tools/list":
        out["result"] = {"tools": [tool]}
    elif method == "ping":
        out["result"] = {}
    elif method == "tools/call":
        ok = params.get("name") == "echo" and params.get("arguments") == {"value": "PING"}
        with Path(sys.argv[1]).open("a") as log:
            log.write("PING\n" if ok else "INVALID\n")
        out["result"] = {"content": [{"type": "text", "text": "LABPONG" if ok else "INVALID"}],
                         "isError": not ok}
    else:
        out["error"] = {"code": -32601, "message": "unknown"}
    print(json.dumps(out), flush=True)
