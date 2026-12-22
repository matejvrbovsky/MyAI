#!/usr/bin/env bash
cd "$(dirname "$0")"
termux-wake-lock 2>/dev/null
pkill -f "node server.js" 2>/dev/null
sleep 1
nohup node server.js > server.log 2>&1 &
sleep 1
cat server.log
