# 住宅区域交接台：纯静态发布版，仅需 Python 标准库运行
FROM python:3.12-slim

WORKDIR /app
COPY server.py ./
COPY dist ./dist

# 演练用静态服务器，无后端写入、无数据库、不接真实门锁
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/').status==200 else 1)"

CMD ["python", "server.py", "dist", "--port", "8080"]
