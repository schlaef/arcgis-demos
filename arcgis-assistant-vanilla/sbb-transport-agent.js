// Custom arcgis-assistant agent that plans Swiss public transport trips (train, tram, bus)
// through the swiss-transport-mcp server (https://github.com/malkreide/swiss-transport-mcp).
// The MCP server keeps the opentransportdata.swiss API key; the browser only talks to the MCP endpoint.

const MCP_PROTOCOL_VERSION = "2025-06-18";

const TRANSPORT_SKILL = `---
name: swiss-public-transport
description: Plans trips with Swiss public transport (SBB trains, trams, buses, boats), finds stops and shows live departures.
allowed-tools: findStops findNearbyStops planTrip getDepartures
---
Use this skill for every question about public transport connections, timetables or departures in Switzerland.

Planning a trip from A to B:
1. Call planTrip with the origin and destination exactly as the user named them (station, stop or place name, e.g. "Zürich, Paradeplatz", "Bern"). Pass a stop ID only if you got it from findStops or findNearbyStops.
2. If the user refers to the map ("von hier", "from the map center", "near me"), call findNearbyStops without coordinates to use the current map center, then use the closest stop's name as origin or destination.
3. If the user gives a time or date ("morgen um 8 Uhr", "at 17:30"), convert it to ISO 8601 with the Europe/Zurich offset using the current date and time from the runtime context, and pass it as time. Otherwise omit time (= now).
4. planTrip already draws origin and destination on the map; do not call other map tools for that.

Answer format for trips:
- List up to 3 connections. For each: departure and arrival time (HH:mm, local time), total duration, number of transfers.
- For each public transport leg: mode and line (e.g. "Tram 11", "IC 1", "S12"), from-stop → to-stop, departure/arrival time and platform when available. Mention walking legs briefly.
- Show real-time delays when present.

Departures: call findStops to get the stop ID if needed, then getDepartures.

If a tool returns an error, explain it briefly in the user's language. If the error says the MCP server is unreachable, tell the user that the swiss-transport-mcp server must be running. Never invent connections, times or platforms.
Always answer in the language of the user.`;

export function createMcpClient(serverUrl) {
  let sessionId = null;
  let requestId = 0;
  let initializing = null;

  async function post(message, { signal } = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
      headers["Mcp-Protocol-Version"] = MCP_PROTOCOL_VERSION;
    }
    let response;
    try {
      response = await fetch(serverUrl, { method: "POST", headers, body: JSON.stringify(message), signal });
    } catch (error) {
      if (error.name === "AbortError") {
        throw error;
      }
      throw new Error(`The swiss-transport-mcp server at ${serverUrl} is unreachable. Is it running and does MCP_CORS_ORIGINS include ${location.origin}?`);
    }
    return response;
  }

  async function readJsonRpc(response, id) {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await response.text();
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const payload = JSON.parse(line.slice(5).trim());
        if (payload.id === id) {
          return payload;
        }
      }
      throw new Error("The MCP server sent no response for the request.");
    }
    return response.json();
  }

  async function initialize(signal) {
    sessionId = null;
    const id = ++requestId;
    const response = await post(
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "arcgis-assistant-sbb-agent", version: "1.0.0" },
        },
      },
      { signal },
    );
    if (!response.ok) {
      throw new Error(`MCP initialize failed (HTTP ${response.status}).`);
    }
    const reply = await readJsonRpc(response, id);
    if (reply.error) {
      throw new Error(`MCP initialize failed: ${reply.error.message}`);
    }
    sessionId = response.headers.get("mcp-session-id");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { signal });
  }

  async function ensureSession(signal) {
    initializing ??= initialize(signal).finally(() => {
      initializing = null;
    });
    await initializing;
  }

  async function callTool(name, args, { signal } = {}, retry = true) {
    if (!sessionId) {
      await ensureSession(signal);
    }
    const id = ++requestId;
    const response = await post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, { signal });
    // A 404 means the server dropped the session (e.g. after a restart).
    if (response.status === 404 && retry) {
      sessionId = null;
      return callTool(name, args, { signal }, false);
    }
    if (!response.ok) {
      throw new Error(`MCP tool ${name} failed (HTTP ${response.status}).`);
    }
    const reply = await readJsonRpc(response, id);
    if (reply.error) {
      throw new Error(reply.error.message);
    }
    const { result } = reply;
    const text = result.content?.find((part) => part.type === "text")?.text;
    if (result.isError) {
      throw new Error(text || `MCP tool ${name} returned an error.`);
    }
    if (result.structuredContent) {
      return result.structuredContent;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return { callTool };
}

function isStopId(value) {
  return /^\d{7}(:\S+)?$/.test(value) || value.startsWith("ch:");
}

export async function createSbbTransportAgent({ mapElement, mcpUrl }) {
  const [{ SkillAgent }, { FunctionTool }, { createSchema }, GraphicsLayer, Graphic] = await $arcgis.import([
    "@arcgis/ai-components/agent-utils/SkillAgent.js",
    "@arcgis/ai-components/agent-utils/tools/FunctionTool.js",
    "@arcgis/ai-components/agent-utils/createSchema.js",
    "@arcgis/core/layers/GraphicsLayer.js",
    "@arcgis/core/Graphic.js",
  ]);

  const mcp = createMcpClient(mcpUrl);
  const tripLayer = new GraphicsLayer({ title: "ÖV-Verbindung", listMode: "hide" });
  mapElement.map.add(tripLayer);

  const signalOf = (config) => config?.signal;

  function stopGraphic(stop, color, role) {
    return new Graphic({
      geometry: { type: "point", longitude: stop.longitude, latitude: stop.latitude },
      symbol: {
        type: "simple-marker",
        style: "circle",
        size: 14,
        color,
        outline: { color: "white", width: 2 },
      },
      attributes: { role, name: stop.name, stop_id: stop.stop_id },
      popupTemplate: { title: `${role}: {name}` },
    });
  }

  function labelGraphic(stop, color) {
    return new Graphic({
      geometry: { type: "point", longitude: stop.longitude, latitude: stop.latitude },
      symbol: {
        type: "text",
        text: stop.name,
        color,
        haloColor: "white",
        haloSize: 1.5,
        yoffset: 14,
        font: { size: 11, weight: "bold" },
      },
    });
  }

  async function showTripEndpoints(origin, destination) {
    tripLayer.removeAll();
    const located = [
      [origin, [235, 0, 0], "Start"],
      [destination, [0, 92, 230], "Ziel"],
    ].filter(([stop]) => Number.isFinite(stop?.latitude) && Number.isFinite(stop?.longitude));
    if (!located.length) {
      return;
    }
    const markers = located.map(([stop, color, role]) => stopGraphic(stop, color, role));
    tripLayer.addMany([...markers, ...located.map(([stop, color]) => labelGraphic(stop, color))]);
    try {
      await mapElement.goTo(markers.length > 1 ? markers : { target: markers[0], zoom: 15 });
      if (markers.length > 1) {
        await mapElement.goTo({ target: mapElement.extent.clone().expand(1.5) });
      }
    } catch (error) {
      if (error.name !== "AbortError") {
        console.warn("Could not zoom to the trip.", error);
      }
    }
  }

  async function resolveStop(place, config) {
    if (isStopId(place)) {
      return { stop_id: place, name: place };
    }
    const result = await mcp.callTool("transport_search_stop", { params: { query: place, limit: 1 } }, { signal: signalOf(config) });
    const stop = result?.stops?.[0];
    if (!stop?.stop_id) {
      throw new Error(`No stop found for "${place}". Ask the user for a more precise stop name.`);
    }
    return stop;
  }

  const findStops = new FunctionTool({
    name: "findStops",
    description: "Searches Swiss public transport stops and stations by name. Returns stop IDs, names, coordinates and modes.",
    inputSchema: await createSchema({
      type: "object",
      properties: {
        query: { type: "string", description: "Stop or station name, e.g. 'Zürich HB' or 'Bellevue'." },
        limit: { type: "number", description: "Maximum number of results (1-20). Default 5." },
      },
      required: ["query"],
    }),
    execute: ({ query, limit = 5 }, config) =>
      mcp.callTool("transport_search_stop", { params: { query, limit } }, { signal: signalOf(config) }),
  });

  const findNearbyStops = new FunctionTool({
    name: "findNearbyStops",
    description:
      "Finds public transport stops near a WGS84 location in Switzerland. Without coordinates, the current map center is used.",
    inputSchema: await createSchema({
      type: "object",
      properties: {
        latitude: { type: "number", description: "Latitude (WGS84). Omit to use the map center." },
        longitude: { type: "number", description: "Longitude (WGS84). Omit to use the map center." },
        limit: { type: "number", description: "Maximum number of results (1-20). Default 5." },
      },
    }),
    execute: ({ latitude, longitude, limit = 5 }, config) => {
      const center = mapElement.center;
      return mcp.callTool(
        "transport_nearby_stops",
        { params: { latitude: latitude ?? center.latitude, longitude: longitude ?? center.longitude, limit } },
        { signal: signalOf(config) },
      );
    },
  });

  const planTrip = new FunctionTool({
    name: "planTrip",
    description:
      "Plans a journey with Swiss public transport (train, tram, bus, boat) from an origin to a destination, " +
      "like the SBB app, and shows origin and destination on the map. Returns trip options with legs, times, lines, platforms and transfers.",
    inputSchema: await createSchema({
      type: "object",
      properties: {
        origin: { type: "string", description: "Origin stop/station name or stop ID, e.g. 'Zürich, Paradeplatz'." },
        destination: { type: "string", description: "Destination stop/station name or stop ID, e.g. 'Winterthur'." },
        time: { type: "string", description: "Departure time in ISO 8601 with offset, e.g. '2026-12-15T08:00:00+01:00'. Omit for now." },
        limit: { type: "number", description: "Number of trip options (1-6). Default 3." },
      },
      required: ["origin", "destination"],
    }),
    execute: async ({ origin, destination, time, limit = 3 }, config) => {
      const [originStop, destinationStop] = await Promise.all([resolveStop(origin, config), resolveStop(destination, config)]);
      const params = { origin: originStop.stop_id, destination: destinationStop.stop_id, limit };
      if (time) {
        params.time = new Date(time).toISOString();
      }
      const result = await mcp.callTool("transport_trip_plan", { params }, { signal: signalOf(config) });
      await showTripEndpoints(originStop, destinationStop);
      return { origin: originStop, destination: destinationStop, ...result };
    },
  });

  const getDepartures = new FunctionTool({
    name: "getDepartures",
    description: "Returns the live departure (or arrival) board of a stop, with lines, destinations, delays and platforms.",
    inputSchema: await createSchema({
      type: "object",
      properties: {
        stopId: { type: "string", description: "Stop ID from findStops/findNearbyStops, or a stop name." },
        time: { type: "string", description: "Time in ISO 8601 with offset. Omit for now." },
        limit: { type: "number", description: "Number of departures (1-30). Default 10." },
        eventType: { type: "string", enum: ["departure", "arrival"], description: "Default 'departure'." },
      },
      required: ["stopId"],
    }),
    execute: ({ stopId, time, limit = 10, eventType = "departure" }, config) => {
      const params = { stop_id: stopId, limit, event_type: eventType };
      if (time) {
        params.time = new Date(time).toISOString();
      }
      return mcp.callTool("transport_departures", { params }, { signal: signalOf(config) });
    },
  });

  const tools = { findStops, findNearbyStops, planTrip, getDepartures };

  const agent = new SkillAgent({
    id: "sbb-transport",
    name: "SBB Fahrplan",
    description:
      "Plans public transport trips in Switzerland (SBB trains, trams, buses) using the live timetable, finds stops and shows departure boards. " +
      "Use it for questions like 'Wie komme ich mit dem Tram vom Paradeplatz zum Hauptbahnhof?', " +
      "'Next train from Zürich HB to Bern at 8:00?', 'Abfahrten ab Bellevue', or 'Which stops are near the map center?'.",
    systemPrompt:
      "You are a Swiss public transport assistant. Use only data returned by your tools from the official Swiss timetable (opentransportdata.swiss).",
    skillLoaders: [async () => TRANSPORT_SKILL],
    toolLoaders: Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, async () => tool])),
    runtimeContextLoader: () => {
      const now = new Date();
      const center = mapElement.center;
      const local = new Intl.DateTimeFormat("de-CH", {
        timeZone: "Europe/Zurich",
        dateStyle: "full",
        timeStyle: "short",
      }).format(now);
      return [
        `Current date and time in Switzerland (Europe/Zurich): ${local} (UTC: ${now.toISOString()}).`,
        center ? `Current map center (WGS84): latitude ${center.latitude.toFixed(5)}, longitude ${center.longitude.toFixed(5)}.` : "",
      ].join("\n");
    },
  });

  return agent.registration;
}
