"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerMessage, Snapshot } from "../lib/types";

const COOKIE = "mahjong-agent-session-id";
function cookieToken() {
  return (
    document.cookie
      .split("; ")
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1) ?? null
  );
}
export function useTable() {
  const [token, setToken] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [connection, setConnection] = useState<
    "connecting" | "connected" | "reconnecting" | "offline"
  >("connecting");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const socket = useRef<WebSocket | null>(null);

  useEffect(() => {
    const cookie = cookieToken();
    // A tab keeps its own identity even when another tab changes the shared cookie.
    const restored = cookie ? (sessionStorage.getItem(COOKIE) ?? cookie) : null;
    setToken(restored);
    if (!restored) {
      sessionStorage.removeItem(COOKIE);
      setConnection("offline");
    }
  }, []);

  useEffect(() => {
    if (!token) return;
    let stopped = false;
    let welcomed = false;
    let retry: ReturnType<typeof setTimeout>;
    let lastMessage = Date.now();
    const connect = () => {
      if (stopped) return;
      setConnection(welcomed ? "reconnecting" : "connecting");
      const ws = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`,
      );
      socket.current = ws;
      ws.onopen = () => {
        lastMessage = Date.now();
        ws.send(JSON.stringify({ type: "hello", sessionId: token }));
      };
      ws.onmessage = (event) => {
        if (stopped) return;
        lastMessage = Date.now();
        const message = JSON.parse(event.data) as ServerMessage;
        if (message.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (message.type === "welcome") {
          welcomed = true;
          sessionStorage.setItem(COOKIE, token);
          setConnection("connected");
        }
        if (message.type === "state") {
          setSnapshot(message);
          setPending(false);
        }
        if (message.type === "error") {
          setError(`error_${message.code}`);
          setPending(false);
        }
      };
      ws.onclose = (event) => {
        if (stopped) return;
        setPending(false);
        if (event.code === 4401 || (event.code === 4409 && !welcomed)) {
          setToken(null);
          setSnapshot(null);
          setConnection("offline");
          sessionStorage.removeItem(COOKIE);
        } else {
          setConnection("reconnecting");
          retry = setTimeout(connect, 1800);
        }
      };
      ws.onerror = () => ws.close();
    };
    connect();
    const heartbeat = setInterval(() => {
      if (socket.current?.readyState === WebSocket.OPEN) {
        if (Date.now() - lastMessage > 45000) socket.current.close();
        else socket.current.send(JSON.stringify({ type: "ping" }));
      }
    }, 15000);
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(heartbeat);
      socket.current?.close();
      socket.current = null;
    };
  }, [token]);

  const login = useCallback(async (username: string) => {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(`error_${result.code}`);
        setPending(false);
        return;
      }
      document.cookie = `${COOKIE}=${result.sessionId}; Path=/; SameSite=Lax`;
      sessionStorage.setItem(COOKIE, result.sessionId);
      setToken(result.sessionId);
    } catch {
      setError("networkError");
      setPending(false);
    }
  }, []);
  const send = useCallback((message: Record<string, unknown>) => {
    if (socket.current?.readyState !== WebSocket.OPEN) {
      setError("connectionLost");
      return;
    }
    setPending(true);
    setError("");
    socket.current.send(JSON.stringify(message));
  }, []);
  const logout = () => {
    if (cookieToken() === token)
      document.cookie = `${COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`;
    sessionStorage.removeItem(COOKIE);
    setToken(null);
    setSnapshot(null);
    setConnection("offline");
    setError("");
  };
  return {
    snapshot,
    connection,
    error,
    clearError: () => setError(""),
    pending,
    send,
    login,
    logout,
  };
}
