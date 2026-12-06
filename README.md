# Mafia 🔪

An online Mafia party game for phones. One person hosts, everyone else joins with a 4-digit code.

## Roles
- **🔪 Mafia** — each night, the Mafia agree on one player to kill.
- **💉 Nurse** — each night, chooses one player to save from any attack (Mafia or Sniper).
- **🕵️ Cop** — each night, investigates one player and privately learns if they're Mafia. With the lobby option **Cop checks two people**, the Cop instead picks two players and only learns whether at least one of them is Mafia, not which one.
- **🔎 Detective** *(off by default)* — each night, follows one player and learns who that player visited (or that they stayed home). The Mafia visit their target, the Nurse visits who they save, the Cop and Detective visit who they check, and the Sniper visits who they shoot. Villagers and Jesters never leave home.
- **🎯 Sniper** — on the Town's side with a limited number of bullets for the whole game. Each night they can shoot someone or hold fire. A bullet is used up even if the Nurse saves the target. The morning report only says who died, never whether the Mafia or the Sniper did it.
- **🃏 Jester** — wins if the Town votes them out. The host chooses in the lobby whether that ends the game or everyone else keeps playing. Killed at night, they just lose.
- **🧑 Villager** — no night power; find the Mafia and vote them out.

Every role can be set in the lobby: 1–6 Mafia, 0–3 Nurses, 0–3 Cops, 0–3 Detectives, 0–3 Snipers (1–5 bullets each), 0–2 Jesters. Anyone left over is a Villager.

## How a round works
1. **Night** — Mafia, Nurse and Cop make their picks on their phones. The night ends as soon as everyone has chosen (or when the optional timer runs out, or the host ends it).
2. **Day** — everyone sees who died, talks in the Town chat, then votes. The player with the most votes is eliminated; a tie or a winning "Skip" means nobody goes.
3. The host starts the next night.

The **Town** wins when all the Mafia are gone. The **Mafia** win when they equal or outnumber everyone else.

## Lobby options (host)
How many of each role (any role except Mafia can be turned off), Sniper bullets, reveal roles on death, dead players spectate, Nurse self-save, Nurse repeat saves, night timer, day timer.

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
