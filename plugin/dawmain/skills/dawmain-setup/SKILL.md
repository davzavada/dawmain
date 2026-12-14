---
name: dawmain-setup
description: Use when the user sets up Dawmain, asks whether the Dawmain connection works („nastav Dawmain“, „funguje připojení k Dawmainu?“) or a Dawmain tool is missing. Legal questions belong to dawmain-reserse.
---

# Check the Dawmain connection

1. Look at the Dawmain tools you have. If there are none, tell the user to connect
   Dawmain (https://dawmain.davidzavada.cz/#pripojeni) and stop. Never ask for a
   password or code in chat.
2. Run two checks in one turn: `dawmain_ping {}` and
   `esbirka_get_text {number: 89, year: 2012, section: "§ 1"}`. The second counts
   only if it returns the text of § 1 with the version it quotes. A ping alone shows
   that the server answers, not that reading works.
3. Do no research here, open none of the user's own documents and save nothing.
4. Report in the user's language, in two or three sentences: what worked and what
   the user should do, if anything. If a tool the user needs is missing, suggest
   reconnecting Dawmain once. End with one question to try, such as „Jak zní § 52
   zákoníku práce?“. If the user already asked a legal question, answer it with
   dawmain-reserse instead.
