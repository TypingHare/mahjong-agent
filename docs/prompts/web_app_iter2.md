You are an expert full-stack developer. Your task is to update the web
application in the `web` workspace.

## Bugfix 1

The game should use "Blood River" instead of "Blood Battle". In other words,
after a player declares Hu, the game should continue until all tiles have been
drawn.

## Bugfix 2

In Sichuan Mahjong (Blood River; 血流成河), the game should support "exchanging
three tiles" (换三张), which should take place before choosing a missing suit.
Search the internet for the rules of this mechanic. You can also check GitHub
for repositories that implement similar functionality.

## Bugfix 3

Currently, when I start the server on my laptop and connect both my laptop and
another device to the same hotspot, the other device cannot access the webpage
using the URL displayed in the console.

## Bugfix 4

When a user disconnects, start a 10-minute timer. If the user does not rejoin
the game within 10 minutes, delete the room they created. All players in that
room should be forcibly removed.

## Bugfix 5

In the game room, when I select a seat and click "+ Take this seat", I don't
actually take that seat. Instead, I move toward it. I'm not sure how you
implemented the algorithm, but it seems incorrect.

## Bugfix 6

When a player discards a tile, they should not be restricted to discarding tiles
from the missing suit. They should be able to discard any tile they want,
including the one they just drew.

## File Management

Do not store all data in a single JSON file. I noticed that everything is
currently stored in `state.json` (in the `.data` directory). Please make the
following changes:

1. Store user data in `.data/users.json`.
2. Store each game in a separate JSON file in the `.data/games` directory. The
   filename should follow the format `<date-time>_<game_id>.json`. Keep in mind
   that the game ID is the room ID, which may be reused.

## UI Changes

Do not add so much text to the pages, especially the lobby. You don't need to
fill empty space with unnecessary text. For example, remove the following:

1. "A little strategy. A good table."
2. "No timer. Take your time."
3. "LOCAL PLAY"
4. The entire "Humans & agents, same table." card.
5. The footer (containing "Majong Agent" and "a little strategy. A good table.")
6. "A seat at the table."
7. "Gather your people. Bring your agents. Play a thoughtful game of Sichuan
   Mahjong."
8. The "Majong Agent / Lobby" breadcrumb at the top of the page.

Make the interface look more like a game and less like a traditional webpage.

Also, increase the font sizes of "Connected", "En/简中", and "SICHUAN · BLOOD
RIVER". Can you make the text noticeably larger and easier to read?

On the "Game records" page, remove "Winners: XXX" from the bottom of each record
card.

The "Lobby" and "Room list" pages look identical. Remove the "Room list" tab.

Make the page non-scrollable and hide the scrollbar.

## New Feature 1

Every user should have a "points" (积分) attribute. Whenever a player declares
Hu, Gang, or performs other scoring actions during a game, the points of all
affected players should be updated accordingly. Design and implement appropriate
point values and scoring algorithms.

## Final Check

1. Update the "How to play" page to reflect all relevant changes.
2. Review all text in the web application and ask yourself: "Is this text easy
   to read?"
