# Multistream Studio — একসাথে সব জায়গায় লাইভ

একবার ক্যামেরা দিয়ে লাইভ করলেই Facebook, YouTube, TikTok (খাড়া 9:16) আর X-এ একসাথে যাবে।

## সত্যি কথা আগে
- এটা চালাতে একটা **সার্ভার/VPS লাগবে**। শুধু ফোন দিয়ে চলবে না, কারণ ভিডিও ভাগ করে পাঠানোর কাজটা সার্ভার করে।
- সার্ভার এখনো দেওয়া হয়নি। নিজের VPS বা কোনো হোস্টিংয়ে বসাতে হবে।
- Stream Key তুমি নিজে পেজে বসাবে। Key কোথাও সেভ হয় না, লগেও দেখায় না।

## চালানোর উপায় ১ — Docker (সহজ)
সার্ভারে Docker থাকলে:
```bash
unzip multistream-studio.zip
cd multistream-studio
docker compose up -d --build
```
তারপর ব্রাউজারে খোলো: `http://সার্ভারের-IP:8080`

## চালানোর উপায় ২ — সরাসরি Node
সার্ভারে Node.js 18+ আর ffmpeg থাকতে হবে:
```bash
cd multistream-studio
npm install
npm start
```
ব্রাউজারে: `http://localhost:8080`

## লোগো/ওয়াটারমার্ক
নিজের লোগো `logo.png` নামে এই ফোল্ডারে রাখো (server.js-এর পাশে)।
Docker দিয়ে চালালে Dockerfile-এ `COPY logo.png ./` লাইনটার সামনের `#` তুলে দাও।
লোগো ভিডিওর উপরে ডান কোণে বসবে।

## ব্যবহার
1. পেজ খোলো, **ক্যামেরা চালু করো** চাপ দাও, অনুমতি দাও।
2. যেই প্ল্যাটফর্মে লাইভ যাবে সেখানে টিক দাও, RTMP URL আর Stream Key বসাও।
   - YouTube: YouTube Studio → Go Live → Stream key
   - Facebook: Live Producer → Stream key
   - TikTok: LIVE Center থেকে RTMP URL ও Key (সবার অ্যাকাউন্টে থাকে না)
   - X: X Media Studio / Live Producer থেকে RTMP URL ও Key
3. **লাইভ শুরু** চাপ দাও। বন্ধ করতে **লাইভ বন্ধ**।

## খেয়াল রাখো
- ক্যামেরা ব্যবহারের জন্য পেজটা **HTTPS**-এ থাকা ভালো (localhost ছাড়া ব্রাউজার ক্যামেরা নাও দিতে পারে)। সার্ভারে ডোমেইন + HTTPS বসালে সবচেয়ে ভালো।
- নেট ধীর হলে Bitrate কমিয়ে দাও।
- Stream Key কাউকে দিও না, স্ক্রিনশটেও দেখিও না।
