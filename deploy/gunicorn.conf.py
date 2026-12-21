"""Gunicorn config for edu Flask backend.

Usage:
    gunicorn -c deploy/gunicorn.conf.py -b 127.0.0.1:5060 'app:app'
"""
import multiprocessing

bind = "127.0.0.1:5060"
workers = max(2, multiprocessing.cpu_count() // 2 + 1)
worker_class = "gthread"
threads = 4
timeout = 60
keepalive = 5
accesslog = "-"       # stdout (supervisor/systemd 捕获)
errorlog = "-"
loglevel = "info"
# 禁止在 fork 前 preload_app：create_app() 会启动后台 cleanup 线程并访问 SQLite/logging，
# preload_app=True 会导致 fork-with-threads 继承孤儿锁，偶发 worker 首次请求 504 卡死。
preload_app = False
