You are an expert frontend developer. You are now tasked with building a web
application for a Mahjong game.

The directory containing `.git` is the project root directory, and the `web`
directory within it is the `web` workspace. You may add, delete, and edit files
only within this workspace. For this task, you must not modify any files outside
the `web` workspace.

From here on, all paths are relative to `web`.

## Objective

You will build a web application that allows both humans and agents to play
Mahjong. The only supported ruleset is **Sichuan Mahjong (Blood Battle)**.

Please keep in mind that this is a course project, so long-term maintenance is
not required. It will not be deployed on a real server, so security-related
considerations can be relaxed.

Humans can open the website and join a game. To allow multiple players to play
together, the application should let humans create a room with four seats. By
default, the room creator occupies one seat. The room should be discoverable by
humans on the same local area network (LAN). To test this, we will open a tab in
each of two browsers and enter two different usernames. When one user creates a
room, we expect the other humans to see it in the "room list".

When humans open the webpage, they must first enter a username. If the username
is already in use in another tab (we will discuss this in more detail in the
Implementation section), the website should reject it and prevent them from
entering the game.

If the username is not in use, the application should create a session token for
the human and store it in a cookie. The cookie should be removed when the
session ends. Therefore, when humans close and reopen the browser and visit the
webpage again, they should be required to enter a username.

Usernames are unique, and all records are associated with the username.
Usernames cannot be changed.

Agents can join a game through WebSocket. Every room has an ID, and an external
program can connect to a specific room through a WebSocket interface. An agent
can receive real-time game information, make a decision like a human, and send
that decision to the server. The server then broadcasts it to all players in the
game.

In this project, humans and agents are collectively called "players".

## Framework

You should build the web application using the Next.js framework, which is
already set up in `web`. Bun is used as the JavaScript runtime and package
manager.

You are allowed and encouraged to install third-party libraries, such as
Three.js, when needed. You should only install popular libraries and avoid niche
libraries. Specifically, you should only install libraries with more than 10,000
weekly downloads.

Because the project does not require long-term maintenance, comprehensive unit
tests are not required. We will test the application by starting it and playing
it on a LAN.

Use `dotenv` to read project-wide environment variables from `.env` in the
workspace root directory. This file must include `PORT`, and the application
must bind to the specified port. If the value of `PORT` is invalid, the
application must fail to start.

While `.env` is ignored by Git, `.env.example` is not. As you build the
application, you are encouraged to add entries to `.env.example`, each with a
clear explanation. You should assume that we will set all environment variables
properly in `.env` before starting the application. However, you must still
validate their values and throw an exception if any are invalid.

All data are stored in JSON files properly. Please assume that there is no
database for this project.

## Implementation

**Before planning the implementation, keep in mind that the application should
be as simple as possible: do not add features that are not mentioned. However,
you may consider adding unmentioned features if they are very basic or
important.**

### Username

When a human opens the website, the frontend should check whether a cookie named
`mahjong-agent-session-id` exists. If it does not, the human must enter a
username. The frontend will send the username to the backend to retrieve a
session ID.

If the username has not been used before, a new session ID will be created and
returned. Otherwise, the session ID associated with the username will be
returned.

Note that all game records should be associated with usernames instead of
session IDs.

After the frontend receives the session ID, it should store it in a cookie and
connect to the backend through a WebSocket connection. The backend should
properly manage WebSocket connections, each associated with a username. Use
heartbeats to monitor connections between the server and clients.

When a human enters a username, if the backend already has a WebSocket
connection associated with that username, it should reject the request and
return an error message. The frontend should display the message properly.

Data transferred between clients and the server should be in JSON format. When
debug mode is enabled (environment variable `DEBUG=1`), all JSON objects sent
through WebSocket connections should be clearly logged to the console, along
with the corresponding username and direction (client to server or server to
client).

### Room

Only human players can create rooms through the frontend. After a player signs
in with a username, the "lobby page" should display a button that allows them to
create a room. Clicking the button creates a room with a unique room ID (a
four-digit number), which will also serve as the game ID. The room ID only needs
to be unique among existing rooms. Two historical games may share the same game
ID.

Every room has four seats, allowing at most four seated players. However, the
game can start with as few as two players. Only the room owner can start the
game.

A "room list page" should show all rooms on the LAN, including each room's ID,
the room owner's username, and the number of seated players (displayed as, for
example, "3/4"). A human can join a full room, but they cannot take a seat.

A human who joins a room can leave the room or give up their seat. If they give
up their seat, they become a spectator and remain in the room. When the game
starts, spectators cannot take any actions, but they can freely switch between
players' perspectives.

The "room page" should display all information about the room, including the
room ID, a list of all players (including seated players and spectators), the
creation date and time, and the ruleset. Note that this iteration only supports
the Sichuan ruleset, but it should still be properly displayed.

The room page should resemble the "game page": it should have an empty Mahjong
table in the middle, surrounded by four seats. Each seat should display the
username of the player occupying it.

### Game

After the game starts, players are taken to the "game page" and cannot leave.
Spectators can leave freely. The application does not allow humans to join as
spectators after the game starts.

Clients continuously receive data from the server through the WebSocket
connection and should display it properly. For example, when the game starts,
the server should send each player a hand (i.e., a sequence of tiles).

Then, the first player draws a tile. The server should send the tile's identity
to the player who draws it and notify the other players that a tile was drawn,
without revealing which tile it was. All game information should be broadcast to
spectators so they can freely switch between players' perspectives.

Next, the player discards a tile. The client sends this information to the
server, which processes it and draws a tile for the next player.

This process repeats until the game ends according to the rules or all tiles on
the table have been drawn.

The game page should display all discarded tiles on the table and clearly show
the number of remaining tiles.

The game page should include a button that sorts the player's hand.

All game information should be clearly displayed on the page. There is no time
limit, so players can take as long as they need to decide which tile to discard.

If a user accidentally exits during a game, they should rejoin with the same
username. Once the WebSocket connection is re-established, they can continue
playing. Other players and spectators should be able to see that the user has
disconnected.

### Records

The "record page" should show a list of game records associated with the current
human player. Each item should include the game's creation and end dates and
times, duration, player usernames, and the winner's username.

### Rule Explanation

The "rule explanation page" should contain a series of pages with text
explaining the rules of Sichuan Mahjong.

### UI

Make sure the webpage always occupies 100% of the height and width of `<html>`.
Remove all margins from `<html>` and `<body>`. You can assume that all human
players use devices with wide screens (laptops, desktops, and iPads). Display a
warning when the screen width is too small.

You can use `<canvas>` to display the game. There are no restrictions on which
components you can use in this project. A flat design is preferred for the user
interface, but the game page should have a slightly 3D appearance. A reference
is available [here][mahjong-game].

You can search online for free Mahjong game assets. If none are available, use
your tools to create scalable vector graphics (SVG) files for all game assets.
Place all game assets in the `assets` directory.

The UI does not have to look fancy, but it should be visually comfortable. Only
a light theme is needed.

No avatars are needed for the game.

The client should support two languages: American English and Simplified
Chinese. Human players can select either language on the lobby page.

## Rules

1. Ensure the code is readable, even though maintainability is not required.
2. `README.md` should **briefly** explain how to start and play the game.

[mahjong-game]:
    https://www.researchgate.net/publication/379694476/figure/fig2/AS:11431281239114886@1714184894720/Graphical-user-interface-of-the-Mahjong-game-in-the-experiment.png
