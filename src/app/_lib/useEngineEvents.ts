"use client";

import { useEffect, useRef } from "react";
import type { EngineEvent } from "@/engine/run/bus";

export type EngineMessage = EngineEvent & { at: number };

export function useEngineEvents(onEvent: (event: EngineMessage) => void): void {
  const handler = useRef(onEvent);
  useEffect(() => {
    handler.current = onEvent;
  });
  useEffect(() => {
    const source = new EventSource("/api/events");
    source.addEventListener("engine", (message) => {
      try {
        handler.current(JSON.parse((message as MessageEvent<string>).data) as EngineMessage);
      } catch {
        return;
      }
    });
    return () => source.close();
  }, []);
}
