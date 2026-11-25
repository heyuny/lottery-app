FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    LOTTERY_HOST=0.0.0.0 \
    LOTTERY_PUBLIC=1

WORKDIR /app
COPY . /app

# 平台会注入 PORT；没注入时 server.py 自己找空闲端口
EXPOSE 8080

CMD ["python", "server.py"]
