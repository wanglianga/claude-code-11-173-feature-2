"""东卧室基层增项许可对照 · 静态发布服务器。

- 直接托管 dist/ 发布目录，纯前端状态机，无后端写入、不接真实门锁。
- 保留附件 lab.py 的延迟演练能力：按 dist/lab.json 配置给 /measurement.json
  注入 650ms 链路延迟，用于验证“首份说明到达前的入口拦截与版面稳定”。
- 所有响应带 Cache-Control: no-store，保证冷开布局统计可复现。
"""
import argparse
import json
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent


def build_handler(root: Path, manifest: dict):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *a):
            super().__init__(*a, directory=str(root))

        def log_message(self, fmt, *a):
            pass  # 验证脚本在浏览器侧统计请求与字节，避免服务端日志干扰

        def guess_type(self, path):
            mime = super().guess_type(path)
            if mime.startswith("text/") or mime == "application/json":
                return mime + "; charset=utf-8"
            return mime

        def do_GET(self):
            path = self.path.split("?")[0]
            delay = manifest.get("delay_ms", {}).get(path, 0)
            if delay:
                time.sleep(delay / 1000)
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            for name, value in manifest.get("headers", {}).get(self.path.split("?")[0], {}).items():
                self.send_header(name, value)
            super().end_headers()

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("site", nargs="?", default=str(HERE / "dist"))
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()
    root = Path(args.site).resolve()
    manifest = json.loads((root / "lab.json").read_text(encoding="utf-8"))
    server = ThreadingHTTPServer(("0.0.0.0", args.port), build_handler(root, manifest))
    print(f"增项许可对照已发布于 http://127.0.0.1:{args.port} （入口 /index.html）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
