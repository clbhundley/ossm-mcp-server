#!/usr/bin/env node

// OSSM WebSocket Control MCP Server
// Handles servo motor control via binary WebSocket commands

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import axios from "axios";

// Command type constants
const CMD_TYPES = {
  LOOP: 0x02,
  VIBRATE: 0x04,
  PAUSE: 0x06,
  SET_SPEED_LIMIT: 0x0A,
  SET_GLOBAL_ACCELERATION: 0x0B,
  SET_RANGE_LIMIT: 0x0C,
  SMOOTH_MOVE: 0x0F
};

// Transition types for easing
const TRANSITION_TYPES = {
  LINEAR: 0,
  SINE: 1,
  CIRC: 2,
  EXPO: 3,
  QUAD: 4,
  CUBIC: 5,
  QUART: 6,
  QUINT: 7
};

// Easing types
const EASE_TYPES = {
  EASE_IN: 0,
  EASE_OUT: 1,
  EASE_IN_OUT: 2,
  EASE_OUT_IN: 3
};

class OSSMController {
  constructor(godotUrl = "http://127.0.0.1:8081") {
    this.godotUrl = godotUrl;
  }

  // Helper to write little-endian integers
  writeUInt32LE(value) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeUInt32LE(value, 0);
    return Array.from(buffer);
  }

  writeInt32LE(value) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32LE(value, 0);
    return Array.from(buffer);
  }

  writeUInt16LE(value) {
    const buffer = Buffer.allocUnsafe(2);
    buffer.writeUInt16LE(value, 0);
    return Array.from(buffer);
  }

  // Send binary command to Godot app
  async sendBinaryCommand(bytes) {
    const hexData = Buffer.from(bytes).toString('hex');

    try {
      const response = await axios.post(`${this.godotUrl}/send_binary`, {
        hex_data: hexData
      }, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 5000
      });

      return {
        success: true,
        status: response.data.status || "sent",
        bytes_sent: bytes.length,
        command_type: this.getCommandName(bytes[0])
      };
    } catch (error) {
      throw new Error(`Failed to send command: ${error.message}`);
    }
  }

  getCommandName(commandByte) {
    const names = {
      0x02: "LOOP",
      0x04: "VIBRATE",
      0x06: "PAUSE",
      0x0A: "SET_SPEED_LIMIT",
      0x0B: "SET_GLOBAL_ACCELERATION",
      0x0C: "SET_RANGE_LIMIT",
      0x0F: "SMOOTH_MOVE"
    };
    return names[commandByte] || `UNKNOWN(0x${commandByte.toString(16)})`;
  }

  // SMOOTH_MOVE Command (0x0F) - 10 bytes (same structure as MOVE)
  async smoothMoveCommand(endTimeMs, position, transition = 'SINE', ease = 'EASE_IN_OUT', aux = 0) {
    const transitionType = TRANSITION_TYPES[transition.toUpperCase()] ?? 1;
    const easeType = EASE_TYPES[ease.toUpperCase()] ?? 2;

    const bytes = [
      CMD_TYPES.SMOOTH_MOVE,
      ...this.writeUInt32LE(endTimeMs),
      ...this.writeUInt16LE(position),
      transitionType,
      easeType,
      aux
    ];

    return await this.sendBinaryCommand(bytes);
  }

  // LOOP Command (0x02) - 19 bytes
  async loopCommand(pushStroke, pullStroke) {
    const bytes = [
      CMD_TYPES.LOOP,
      // Push stroke (9 bytes)
      ...this.writeUInt32LE(pushStroke.durationMs),
      ...this.writeUInt16LE(0), // Dummy position - ignored by firmware
      TRANSITION_TYPES[pushStroke.transition.toUpperCase()] ?? 1,
      EASE_TYPES[pushStroke.ease.toUpperCase()] ?? 2,
      pushStroke.aux ?? 0,
      // Pull stroke (9 bytes)
      ...this.writeUInt32LE(pullStroke.durationMs),
      ...this.writeUInt16LE(10000), // Dummy position - ignored by firmware
      TRANSITION_TYPES[pullStroke.transition.toUpperCase()] ?? 1,
      EASE_TYPES[pullStroke.ease.toUpperCase()] ?? 2,
      pullStroke.aux ?? 0
    ];

    return await this.sendBinaryCommand(bytes);
  }

  // VIBRATE Command (0x04) - 13 bytes
  async vibrateCommand(durationMs, halfPeriodMs, position, range, smooth = 112) {
    const bytes = [
      CMD_TYPES.VIBRATE,
      ...this.writeInt32LE(durationMs), // Can be negative for infinite
      ...this.writeUInt32LE(halfPeriodMs),
      ...this.writeUInt16LE(position),
      range,
      smooth
    ];

    return await this.sendBinaryCommand(bytes);
  }

  // PAUSE Command (0x06) - 1 byte
  async pauseCommand() {
    return await this.sendBinaryCommand([CMD_TYPES.PAUSE]);
  }

  // SET_SPEED_LIMIT Command (0x0A) - 5 bytes
  async setSpeedLimitCommand(speedHz) {
    const bytes = [
      CMD_TYPES.SET_SPEED_LIMIT,
      ...this.writeUInt32LE(speedHz)
    ];

    return await this.sendBinaryCommand(bytes);
  }

  // SET_GLOBAL_ACCELERATION Command (0x0B) - 5 bytes
  async setGlobalAccelerationCommand(accel) {
    const bytes = [
      CMD_TYPES.SET_GLOBAL_ACCELERATION,
      ...this.writeUInt32LE(accel)
    ];

    return await this.sendBinaryCommand(bytes);
  }

  // SET_RANGE_LIMIT Command (0x0C) - 4 bytes
  async setRangeLimitCommand(range, limit) {
    const rangeType = range.toUpperCase() === 'MAX_RANGE' ? 1 : 0;

    const bytes = [
      CMD_TYPES.SET_RANGE_LIMIT,
      rangeType,
      ...this.writeUInt16LE(limit)
    ];

    return await this.sendBinaryCommand(bytes);
  }
}

// Create MCP server
const server = new Server(
  {
    name: "ossm-websocket-control",
    version: "2.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const controller = new OSSMController();

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "ossm_smooth_move",
        description: "Execute a smooth point-to-point motion with easing curves",
        inputSchema: {
          type: "object",
          properties: {
            durationMs: {
              type: "integer",
              description: "Duration of movement in milliseconds"
            },
            position: {
              type: "integer",
              description: "Target position (0-10000)",
              minimum: 0,
              maximum: 10000
            },
            transition: {
              type: "string",
              enum: ["LINEAR", "SINE", "CIRC", "EXPO", "QUAD", "CUBIC", "QUART", "QUINT"],
              description: "Transition type (default: LINEAR)"
            },
            ease: {
              type: "string",
              enum: ["EASE_IN", "EASE_OUT", "EASE_IN_OUT", "EASE_OUT_IN"],
              description: "Easing type (default: EASE_IN_OUT)"
            },
            aux: {
              type: "integer",
              description: "Auxiliary functions bitmask",
              default: 0
            }
          },
          required: ["durationMs", "position"]
        }
      },
      {
        name: "ossm_loop",
        description: "Define continuous back-and-forth motion pattern",
        inputSchema: {
          type: "object",
          properties: {
            pushStroke: {
              type: "object",
              properties: {
                durationMs: {
                  type: "integer",
                  description: "Duration in milliseconds"
                },
                transition: {
                  type: "string",
                  enum: ["LINEAR", "SINE", "CIRC", "EXPO", "QUAD", "CUBIC", "QUART", "QUINT"],
                  description: "Transition type"
                },
                ease: {
                  type: "string",
                  enum: ["EASE_IN", "EASE_OUT", "EASE_IN_OUT", "EASE_OUT_IN"],
                  description: "Easing type"
                },
                aux: {
                  type: "integer",
                  default: 0,
                  description: "Auxiliary functions" }
              },
              required: ["durationMs", "transition", "ease"]
            },
            pullStroke: {
              type: "object",
              properties: {
                durationMs: {
                  type: "integer",
                  description: "Duration in milliseconds"
                },
                transition: {
                  type: "string",
                  enum: ["LINEAR", "SINE", "CIRC", "EXPO", "QUAD", "CUBIC", "QUART", "QUINT"],
                  description: "Transition type"
                },
                ease: {
                  type: "string",
                  enum: ["EASE_IN", "EASE_OUT", "EASE_IN_OUT", "EASE_OUT_IN"],
                  description: "Easing type"
                },
                aux: {
                  type: "integer",
                  default: 0,
                  description: "Auxiliary functions" }
              },
              required: ["durationMs", "transition", "ease"]
            }
          },
          required: ["pushStroke", "pullStroke"]
        }
      },
      {
        name: "ossm_vibrate",
        description: "Configure vibration pattern with adjustable waveform",
        inputSchema: {
          type: "object",
          properties: {
            durationMs: {
              type: "integer",
              description: "Duration in ms (-1 for infinite, 0 to stop)"
            },
            halfPeriodMs: {
              type: "integer",
              description: "Half period in ms (controls frequency). Lower values = faster vibration.",
              minimum: 10
            },
            position: {
              type: "integer",
              description: "Origin position (0-10000)",
              minimum: 0,
              maximum: 10000
            },
            range: {
              type: "integer",
              description: "Stroke range percentage (0-20). Designed to use small ranges (2-10%)",
              minimum: 0,
              maximum: 20
            },
            smooth: {
              type: "integer",
              description: "Waveform smoothing (100=triangle, 200=square). Larger values can cause skipping at high speeds.",
              minimum: 100,
              maximum: 200,
              default: 112
            }
          },
          required: ["durationMs", "halfPeriodMs", "position", "range"]
        }
      },
      {
        name: "ossm_pause",
        description: "Pause current motion",
        inputSchema: {
          type: "object",
          properties: {}
        }
      },
      {
        name: "ossm_set_speed_limit",
        description: "Set motor speed limit across all modes",
        inputSchema: {
          type: "object",
          properties: {
            speedHz: {
              type: "integer",
              description: "Maximum speed in steps/sec"
            }
          },
          required: ["speedHz"]
        }
      },
      {
        name: "ossm_set_acceleration",
        description: "Set motor acceleration limit across all modes",
        inputSchema: {
          type: "object",
          properties: {
            accel: {
              type: "integer",
              description: "Maximum acceleration in steps/sec²"
            }
          },
          required: ["accel"]
        }
      },
      {
        name: "ossm_set_range_limit",
        description: "Set motion range limits",
        inputSchema: {
          type: "object",
          properties: {
            range: {
              type: "string",
              enum: ["MIN_RANGE", "MAX_RANGE"],
              description: "Which range limit to set"
            },
            limit: {
              type: "integer",
              description: "Position limit (0-10000)",
              minimum: 0,
              maximum: 10000
            }
          },
          required: ["range", "limit"]
        }
      }
    ]
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    let result;

    switch (name) {
      case "ossm_smooth_move":
        result = await controller.smoothMoveCommand(
          args.durationMs,
          args.position,
          args.transition,
          args.ease,
          args.aux
        );
        break;
      case "ossm_loop":
        result = await controller.loopCommand(args.pushStroke, args.pullStroke);
        break;
      case "ossm_vibrate":
        result = await controller.vibrateCommand(
          args.durationMs,
          args.halfPeriodMs,
          args.position,
          args.range,
          args.smooth
        );
        break;
      case "ossm_pause":
        result = await controller.pauseCommand();
        break;
      case "ossm_set_speed_limit":
        result = await controller.setSpeedLimitCommand(args.speedHz);
        break;
      case "ossm_set_acceleration":
        result = await controller.setGlobalAccelerationCommand(args.accel);
        break;
      case "ossm_set_range_limit":
        result = await controller.setRangeLimitCommand(args.range, args.limit);
        break;
      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: `Error: ${error.message}`
        }
      ],
      isError: true
    };
  }
});

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("OSSM WebSocket Control MCP server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
