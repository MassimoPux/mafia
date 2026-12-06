# Mafia 🔪

An online Mafia party game for phones. One person hosts, everyone else joins with a 4-digit code.

## Roles
- **🔪 Mafia** — each night, the Mafia agree on one player to kill.
- **💉 Nurse** — each night, chooses one player to save. If the Mafia picked them, they survive.
- **🕵️ Cop** — each night, investigates one player and privately learns if they're Mafia.
- **🧑 Villager** — no night power; find the Mafia and vote them out.

## How a round works
1. **Night** — Mafia, Nurse and Cop make their picks on their phones. The night ends as soon as everyone has chosen (or when the optional timer runs out, or the host ends it).
2. **Day** — everyone sees who died, talks in the Town chat, then votes. The player with the most votes is eliminated; a tie or a winning "Skip" means nobody goes.
3. The host starts the next night.

The **Town** wins when all the Mafia are gone. The **Mafia** win when they equal or outnumber everyone else.

## Lobby options (host)
Number of Mafia, Nurse on/off, Cop on/off, reveal roles on death, dead players spectate, Nurse self-save, Nurse repeat saves, night timer, day timer.

Also: private Mafia chat, a Graveyard chat for the dead, reconnect on refresh, kick players, share invite link, play again with the same lobby.

## Run locally
```bash
npm start          # http://localhost:3000
npm test           # plays two full simulated games
```
No dependencies — just Node 18+.

## Deploy on Render
New → Web Service → connect this repo. Build command `npm install`, start command `npm start` (or use the included `render.yaml` Blueprint).
Games live in memory, so a redeploy or the free plan sleeping ends any games in progress.
