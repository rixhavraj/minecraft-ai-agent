import path from "node:path";
import { config } from "./config/config.js";
import { openDatabase } from "./database/database.js";
import { memoryStore } from "./database/memory_store.js";
import { logger } from "./utils/logger.js";
import { MinecraftSupervisor } from "./integrations/minecraft_supervisor.js";
import { createTelegramController } from "./integrations/telegram.js";
import { createTransitionNotifier } from "./integrations/transition_notifier.js";
import { askModelWithFallback } from "./integrations/providers.js";
import { SurvivalController } from "./agents/survival.js";
import { taskExecutor } from "./tasks/task_executor.js";
import { dispatchCommand } from "./integrations/command_dispatcher.js";
import { PlayerStateController } from "./state/player_state_controller.js";
import { NPCBehaviourController } from "./agents/npc_behaviour_controller.js";
import { HybridModeController } from "./agents/hybrid_mode_controller.js";
import { CognitiveLoop } from "./agents/cognitive_loop.js";
import { createDashboard } from "./integrations/dashboard.js";
import { SystemHealthMonitor } from "./monitoring/system_health_monitor.js";
import { IntelligenceEventBus } from "./intelligence/parallel/eventBus.js";
import { DecisionController } from "./intelligence/parallel/decisionController.js";
import { InstanceLock } from "./infrastructure/instance_lock.js";
import { ShutdownCoordinator } from "./infrastructure/shutdown_manager.js";

// Auto-register all 97 skills
import "./skills/index.js";

// One mode authority shared by every autonomous brain.
const modeController = new HybridModeController({ taskExecutor });
const intelligenceBus = new IntelligenceEventBus();
const decisionController = new DecisionController({
  taskExecutor,
  eventBus: intelligenceBus,
});
// Paused user objectives may resume only when the decision authority considers
// the world safe (no HIGH/CRITICAL threat band).
taskExecutor.canResumeObjective = () => decisionController.safeToResume();
let lastMode = modeController.mode;
const modeWatcher = setInterval(() => {
  const next = modeController.mode;
  if (next !== lastMode) {
    logger.info({ from: lastMode, to: next }, "Hybrid mode transition");
    lastMode = next;
  }
}, 2_000);
modeWatcher.unref?.();

// Fatal paths must stop the world cleanly (checkpoint, disconnect, release the
// lock) instead of leaving a half-alive process holding the instance lock.
let activeShutdown = null;
let fatalShutdownStarted = false;
function runFatalShutdown(label, error) {
  logger.fatal(
    { err: error, stack: error?.stack, pid: process.pid },
    label,
  );
  if (fatalShutdownStarted) return;
  fatalShutdownStarted = true;
  if (!activeShutdown) {
    process.exitCode = 1;
    return;
  }
  void activeShutdown
    .shutdown(label, 1)
    .finally(() => process.exit(1));
}
process.on("uncaughtException", (error) => {
  runFatalShutdown("Process uncaughtException", error);
});
process.on("unhandledRejection", (reason) => {
  runFatalShutdown(
    "Process unhandledRejection",
    reason instanceof Error ? reason : new Error(String(reason)),
  );
});

async function start() {
  const lockPath = path.resolve("data", "minecraft-ai-squad.lock");
  const lock = new InstanceLock({
    lockPath,
    appName: "minecraft-ai-squad",
    projectDir: process.cwd(),
    commandLine: process.argv.join(" "),
  });
  const acquisition = lock.acquire();
  if (!acquisition.acquired) {
    logger.error(
      {
        lockPath,
        pid: process.pid,
        reason: acquisition.reason,
        owner: acquisition.owner ?? null,
        detail: acquisition.detail ?? null,
      },
      "Refusing to start: another live minecraft-ai-squad instance owns the lock",
    );
    process.exitCode = 1;
    return;
  }

  const shutdownCoordinator = new ShutdownCoordinator({ timeoutMs: 15_000 });
  activeShutdown = shutdownCoordinator;
  const shutdown = async (signal, exitCode = 0) => {
    await shutdownCoordinator.shutdown(signal, exitCode);
    process.exit(exitCode);
  };
  process.once("SIGINT", () => void shutdown("SIGINT", 0));
  process.once("SIGTERM", () => void shutdown("SIGTERM", 0));
  if (process.platform === "win32") {
    process.once("SIGBREAK", () => void shutdown("SIGBREAK", 0));
  }
  // Graceful shutdown + local status request from a parent process manager
  // (IPC only; never exposed over the network).
  if (typeof process.send === "function") {
    process.on("message", (message) => {
      if (message?.type === "shutdown") {
        const code = Number.isInteger(message.exitCode) ? message.exitCode : 0;
        void shutdown(message.reason ?? "IPC_SHUTDOWN", code);
      } else if (message?.type === "status") {
        try {
          process.send?.({
            type: "status",
            pid: process.pid,
            lock: lock.describe(),
            connection: primarySupervisor()?.snapshot?.() ?? null,
            databaseConnected: Boolean(database),
            telegramConfigured: Boolean(config.telegram.botToken && config.telegram.ownerId),
            botCount: bots.size,
            task: taskExecutor.getStatus(),
          });
        } catch {
          /* parent went away */
        }
      } else if (message?.type === "disconnect") {
        // Local control channel used by the acceptance harness to simulate a
        // real connection loss without touching the Minecraft server.
        const accepted = primarySupervisor()?.dropConnection?.(
          message.reason ?? "Controlled disconnect request",
        ) ?? false;
        if (typeof process.send === "function") {
          process.send({ type: "disconnect-ack", accepted });
        }
      } else if (message?.type === "objective") {
        // Owner-equivalent local objective submission for live acceptance.
        const instruction = typeof message.instruction === "string" ? message.instruction.trim() : "";
        if (instruction) {
          const priority = Number.isInteger(message.priority) ? message.priority : 90;
          logger.info({ instruction, priority }, "IPC objective received");
          void taskExecutor
            .submitCommand(instruction, priority, "Owner")
            .then((task) => {
              logger.info({ taskId: task.id, status: task.status }, "IPC objective accepted");
              process.send?.({
                type: "objective-ack",
                taskId: task.id,
                status: task.status,
                instruction: task.instruction,
              });
            })
            .catch((error) => {
              logger.error({ err: error.message }, "IPC objective rejected");
              process.send?.({ type: "objective-ack", error: error.message });
            });
        }
      }
    });
  }

  let database;
  let telegram;
  let dashboard;
  let telegramLastSuccessAt = null;
  const bots = new Map();
  const minecraftSupervisors = new Map();
  const survivalControllers = new Map();
  const playerStates = new Map();
  const autonomyControllers = new Map();
  let startupNotified = false;
  let recoveringAfterDisconnect = false;
  const notifiedTransitions = createTransitionNotifier({
    windowMs: 60_000,
    notify: async (text) => telegram?.notify(text),
  });
  const notifyTransition = async (key, text, windowMs = 60_000) => {
    const delivered = await notifiedTransitions.send(key, text, windowMs);
    if (delivered) telegramLastSuccessAt = new Date().toISOString();
    return delivered;
  };
  const primarySupervisor = () =>
    minecraftSupervisors.values().next().value ?? null;
  const healthMonitor = new SystemHealthMonitor({
    getBot: () => bots.values().next().value ?? null,
    taskExecutor,
    memoryStore,
    getConnectionSnapshot: () => primarySupervisor()?.snapshot?.() ?? null,
    getLockSnapshot: () => lock.describe(),
    getTelegramStatus: () => telegram?.getStatus?.() ?? {
      configured: Boolean(config.telegram.botToken && config.telegram.ownerId),
      connected: Boolean(telegramLastSuccessAt),
      lastSuccessAt: telegramLastSuccessAt,
      lastError: null,
    },
    getDatabaseStatus: () => ({
      configured: Boolean(config.database.host),
      connected: Boolean(database),
      host: config.database.host,
      database: config.database.name,
    }),
  });
  healthMonitor.start();

  const resumePausedObjectiveAfterReconnect = (attempt = 0) => {
    if (!recoveringAfterDisconnect) return;
    if (!taskExecutor.pausedObjectives?.length) {
      recoveringAfterDisconnect = false;
      return;
    }
    if (attempt > 6) return;
    const timer = setTimeout(() => {
      let resumed = false;
      try {
        resumed = taskExecutor._maybeAutoResume?.() ?? false;
      } catch (error) {
        logger.warn({ err: error.message }, "Could not auto-resume objective after reconnect");
      }
      if (resumed) recoveringAfterDisconnect = false;
      else resumePausedObjectiveAfterReconnect(attempt + 1);
    }, 3_000);
    timer.unref?.();
  };

  shutdownCoordinator
    .register("background-work", async () => {
      clearInterval(modeWatcher);
      // Preserve the owner's objective and checkpoint before disabling work.
      taskExecutor.pauseActiveTask?.("APPLICATION_SHUTDOWN");
      taskExecutor.isPaused = true;
      taskExecutor.isEmergencyStopped = true;
      for (const autonomy of autonomyControllers.values()) autonomy.stop();
      for (const survival of survivalControllers.values()) survival.stop();
      for (const state of playerStates.values()) state.stop();
    })
    .register("minecraft-connections", async () => {
      for (const supervisor of minecraftSupervisors.values()) {
        supervisor.stop("Application shutdown");
      }
    })
    .register("telegram-polling", async () => {
      telegram?.stop();
    })
    .register("database", async () => {
      await database?.end();
    })
    .register("dashboard", async () => {
      dashboard?.close();
    })
    .register("health-monitor", async () => {
      healthMonitor.stop();
    })
    .register("instance-lock", async () => {
      lock.release();
    });

  try {
    // Attempt MySQL database connection if configured; SQLite is always active
    try {
      database = await openDatabase(config.database);
      logger.info("MySQL persistence connected and schema initialized");
    } catch (dbErr) {
      logger.warn(
        { err: dbErr.message },
        "MySQL unavailable; relying on primary SQLite persistent memory store",
      );
    }

    // Production runs exactly one Minecraft connection. The configured
    // primary identity is the only bot allowed to connect; the internal skill
    // registry is not a set of Minecraft accounts.
    const primaryDefinition = {
      name: "newbee",
      ...config.minecraft,
      username: "newbee",
    };
    const definitions = primaryDefinition.port ? [primaryDefinition] : [];

    if (!definitions.length) {
      logger.info(
        "Minecraft integration disabled; configure MINECRAFT_PORT and MINECRAFT_USERNAME to enable it",
      );
    }

    for (const definition of definitions) {
      const supervisor = new MinecraftSupervisor(
        definition,
        async (username, message, minecraftBot) => {
          const text = message.trim();
          // Detect commands or natural gameplay instructions
          const isCommand =
            text.startsWith("!") ||
            text.startsWith("/") ||
            /^(follow|come|stop|halt|wait|where|coords?|coordinates?|position|mine|build|farm|craft|explore|defend|protect|status|inv|inventory|help|find|hunt|eat|sleep|collect|gather|go|navigate|return|set)\b/i.test(
              text,
            ) ||
            /\b(follow|come here|stop|coordinates?|where)\b/i.test(text);

          if (isCommand) {
            const commandText =
              text.startsWith("!") || text.startsWith("/")
                ? text.slice(1).trim()
                : text;
            const reply = await dispatchCommand(commandText, {
              bot: minecraftBot,
              telegram,
              username,
              npcController: autonomyControllers.get(definition.name),
            });
            minecraftBot.chat(reply.slice(0, 240));
          } else if (message.length <= 180) {
            const order =
              config.providers.provider === "auto"
                ? config.providers.providerOrder
                : [config.providers.provider];
            const candidates = order.map((candidateProvider) => ({
              provider: candidateProvider,
              apiKey:
                candidateProvider === "groq"
                  ? config.providers.groqApiKey
                  : candidateProvider === "google"
                    ? config.providers.googleApiKey
                    : candidateProvider === "huggingface"
                      ? config.providers.huggingFaceApiKey
                      : candidateProvider === "openrouter"
                        ? config.providers.openRouterApiKey
                        : undefined,
              model:
                candidateProvider === "groq"
                  ? config.providers.groqModel
                  : candidateProvider === "google"
                    ? config.providers.googleModel
                    : candidateProvider === "ollama"
                      ? config.providers.ollamaModel
                      : candidateProvider === "huggingface"
                        ? config.providers.huggingFaceModel
                        : config.providers.openRouterModel,
              baseUrl: config.providers.ollamaBaseUrl,
            }));
            if (
              candidates.some(
                (candidate) =>
                  candidate.apiKey || candidate.provider === "ollama",
              )
            ) {
              const answer = await askModelWithFallback({
                providers: candidates,
                prompt: `You are ${definition.name}, a friendly Minecraft AI squad member. Reply briefly to ${username}: ${message}`,
              });
              minecraftBot.chat(answer.text.replace(/\s+/g, " ").slice(0, 240));
            }
          }
        },
        {
          // Bounded, observable reconnect policy (Phase 5). The owner is
          // notified after the final failed attempt instead of retrying forever.
          maxRetries: config.minecraft.reconnectMaxAttempts,
          baseDelayMs: config.minecraft.reconnectBaseDelayMs,
          maxDelayMs: config.minecraft.reconnectMaxDelayMs,
          spawnTimeoutMs: config.minecraft.spawnTimeoutMs,
        },
      );
      minecraftSupervisors.set(definition.name, supervisor);
      supervisor.on("bot", (bot) => bots.set(definition.name, bot));
      supervisor.on("disconnect", (detail) => {
        recoveringAfterDisconnect = true;
        // Stop gameplay immediately; the socket is gone.
        survivalControllers.get(definition.name)?.stop();
        playerStates.get(definition.name)?.stop();
        autonomyControllers.get(definition.name)?.stop();
        const bot = bots.get(definition.name);
        try {
          bot?.pathfinder?.stop?.();
          bot?.clearControlStates?.();
        } catch {
          /* socket already closed */
        }
        // Pause, never cancel: the checkpoint survives the reconnect.
        taskExecutor.pauseActiveTask?.("MINECRAFT_DISCONNECTED");
        taskExecutor.detachBot?.(bot, detail.generation);
        bots.delete(definition.name);
        logger.warn(
          {
            agent: definition.name,
            reason: detail.reason,
            category: detail.category,
            generation: detail.generation,
            lastPosition: detail.lastPosition,
            willRetry: detail.willRetry,
          },
          "Minecraft disconnected",
        );
        if (detail.willRetry) {
          void notifyTransition(
            `disconnect:${detail.generation}:${detail.at}`,
            `Agent001 disconnected from Minecraft. Reason: ${detail.reason}. Active task checkpoint saved. Reconnecting in ${Math.max(1, Math.round(detail.delay / 1000))}s (attempt ${detail.attempt} of ${detail.maxRetries}).`,
          );
        }
      });
      supervisor.on("reconnect-attempt", ({ attempt, maxRetries }) => {
        void notifyTransition(
          `reconnect:${supervisor.generation}:${attempt}`,
          `Attempting Minecraft reconnection. Attempt ${attempt} of ${maxRetries}.`,
        );
      });
      supervisor.on("exhausted", ({ maxRetries, reason }) => {
        logger.error(
          { agent: definition.name, maxRetries, reason },
          "Minecraft reconnection exhausted",
        );
        void notifyTransition(
          `exhausted:${supervisor.generation}`,
          `Agent001 could not reconnect after ${maxRetries} attempts. Automatic retries stopped. Reason: ${reason}. Please check the Minecraft server.`,
          0,
        );
      });
      supervisor.on("connection-error", ({ error }) => {
        logger.warn({ agent: definition.name, err: error }, "Minecraft connection error observed");
      });
      supervisor.on("spawn", (bot) => {
        if (!taskExecutor.setBot(bot, supervisor.generation)) {
          logger.error(
            { agent: definition.name, generation: supervisor.generation },
            "Refusing gameplay startup because executor attachment failed",
          );
          return;
        }
        playerStates.get(definition.name)?.stop();
        survivalControllers.get(definition.name)?.stop();
        autonomyControllers.get(definition.name)?.stop();
        const playerState = new PlayerStateController(bot, {
          worldId: definition.worldId,
        });
        playerState.start();
        playerStates.set(definition.name, playerState);
        playerState.on("updated", ({ state }) => {
          if (state.health != null && state.health <= 6) {
            logger.warn(
              { agent: definition.name, health: state.health },
              "Player state reports critical health",
            );
          }
        });
        if (config.recovery.enabled) void taskExecutor.recoverUnfinishedTasks();

        const survival = new SurvivalController(bot, {
          taskExecutor,
          // Wide enough for the decision controller's hysteresis bands
          // (moderate/low) to work; escape dispatch is owned by the controller.
          threatRadius: 16,
          onEvent: (event) => {
            logger.info({ agent: definition.name, event }, "Survival update");
            void telegram?.notify(`Survival: ${event}`);
          },
        });
        survival.setEventBus(intelligenceBus);
        survival.setDecisionController(decisionController);
        survival.start();
        survivalControllers.set(definition.name, survival);
        if (config.autonomy.enabled) {
          const autonomy = new NPCBehaviourController(bot, taskExecutor, {
            intervalMs: config.autonomy.intervalMs,
          });
          autonomy.setCognitiveLoop(
            new CognitiveLoop({ bot, playerState, taskExecutor }),
          );
          autonomy.setModeController(modeController);
          autonomy.start();
          autonomyControllers.set(definition.name, autonomy);
        }

        if (!startupNotified) {
          startupNotified = true;
          void notifyTransition(
            `startup:${supervisor.generation}`,
            "Agent001 started. Minecraft connection established. Player spawn verified.",
          );
        } else if (recoveringAfterDisconnect) {
          void notifyTransition(
            `recovered:${supervisor.generation}`,
            "Agent001 reconnected. Login and spawn verified. Restoring previous task.",
          );
          resumePausedObjectiveAfterReconnect();
        }
      });
      supervisor.start();
    }

    // Keep internal lifecycle events out of Telegram. The group should read like
    // a normal conversation, not like a debug console.
    const humanProgressMessage = (update) => {
      const text = String(update).trim();
      if (/\b(?:escape danger|defend nearby threats)\b/i.test(text)) return null;
      let match;

      match = text.match(/^\[TASK RECEIVED\].*?\"(.+)\"$/);
      if (match) return `I got it. I’m starting: “${match[1]}”`;
      match = text.match(/^\[STEP \d+\/\d+\]\s*\(([^)]+)\)\s*->\s*(.+)$/);
      if (match) return `I’m working on it now. ${match[2]}`;
      match = text.match(/^\[OBJECTIVE COMPLETED\]\s*(.*)$/);
      if (match)
        return `Done. ${match[1] || "The objective was completed successfully."}`;
      match = text.match(/^\[TASK FAILED\]\s*(.*)$/);
      if (match && /RECIPE_UNAVAILABLE|INVALID_ITEM|CIRCULAR_RECIPE/.test(match[1]))
        return `I don't know a verified crafting procedure yet. ${match[1]} Please teach me the recipe or clarify the item.`;
      if (match && /MISSING_CRAFTING_TABLE/.test(match[1]))
        return `I need an accessible crafting table before continuing. ${match[1]} Please tell me where to find one.`;
      if (match && /MISSING_INGREDIENTS|TOOL_REQUIREMENT_FAILURE/.test(match[1]))
        return `I couldn't continue because a required ingredient or tool is unavailable. ${match[1]} Should I gather more materials?`;
      if (match)
        return `I couldn’t finish that task. ${match[1] || "I’ll need another approach."}`;
      match = text.match(/^\[WAITING_FOR_INPUT\]\s*(.*)$/);
      if (match) return null;
      match = text.match(/^\[ERROR\]\s*(.*)$/);
      if (match) return `Something went wrong while I was working: ${match[1]}`;
      match = text.match(/^\[CANCELLED\]\s*(.*)$/);
      if (match) return `Okay, I stopped the task. ${match[1]}`;
      if (/^\[(PAUSED|RESUMED|EMERGENCY STOP|SYSTEM READY)\]/.test(text)) {
        return text.replace(/^\[[^\]]+\]\s*/, "");
      }
      return null;
    };

    // Stream only useful, conversational progress to Telegram and in-game chat.
    taskExecutor.setProgressCallback((update) => {
      const humanMessage = humanProgressMessage(update);
      if (humanMessage) void telegram?.notify(humanMessage);
      for (const b of bots.values()) {
        if (
          humanMessage &&
          (/^\[STEP/.test(update) ||
            humanMessage.startsWith("Done.") ||
            humanMessage.startsWith("I couldn’t"))
        ) {
          b.chat(humanMessage.slice(0, 160));
        }
      }
    });

    taskExecutor.on("task:terminal", ({ task, status }) => {
      if (
        status !== "completed" ||
        ["Autonomy", "CognitiveLoop", "NPCBehaviour", "Survival"].includes(
          task.issuerName,
        )
      )
        return;
      const verified = (task.results ?? [])
        .map((step) => step.result)
        .filter(Boolean);
      const inventory = verified.find((result) => Array.isArray(result.items));
      if (inventory) {
        const items = inventory.items.length
          ? inventory.items
              .map((item) => `${item.name} x${item.count}`)
              .join(", ")
          : "empty";
        void telegram?.notify(
          `Verified inventory: ${items}. Total items: ${inventory.totalItems}. Empty slots: ${inventory.emptySlots}.`,
        );
      }
    });

    // Human-in-the-loop and pause/resume transitions only (no per-tick spam).
    taskExecutor.on("task:paused", ({ task, reason }) => {
      if (reason === "MINECRAFT_DISCONNECTED") return; // covered by the disconnect message
      notifyTransition(
        `paused:${task.id}:${reason}`,
        `Paused "${task.instruction}" (${reason}). Checkpoint saved at step ${(task.currentStepIndex || 0) + 1}; I will resume it when it is safe.`,
      );
    });
    taskExecutor.on("task:resumed", ({ task, reason }) => {
      notifyTransition(
        `resumed:${task.id}:${reason}`,
        `Resuming "${task.instruction}" from its saved checkpoint (${reason}).`,
      );
    });
    taskExecutor.on("task:waiting", ({ task, reason }) => {
      const state = taskExecutor.readWorldState();
      const position = state?.position
        ? `(${state.position.x.toFixed(1)}, ${state.position.y.toFixed(1)}, ${state.position.z.toFixed(1)})`
        : "unknown";
      const inventory = state?.inventory?.length
        ? state.inventory.map(({ name, count }) => `${name} x${count}`).join(", ")
        : "empty or unavailable";
      const attempted = (task.results ?? []).map(({ skillId }) => skillId).join(" → ") || "none";
      const helpText = [
        `Task needs your input: "${task.originalInstruction ?? task.instruction}"`,
        `Failure: ${reason}`,
        `Location: ${position}`,
        `Inventory: ${inventory}`,
        `Steps attempted: ${attempted}`,
        `Please provide the missing item, skill, or instruction; task #${task.id.slice(0, 8)} is WAITING_FOR_INPUT.`,
      ].join("\n");
      void notifyTransition(`waiting:${task.id}:${task.currentStepIndex}`, helpText, 0);
    });
    taskExecutor.on("task:waiting", ({ task, reason }) => {
      notifyTransition(
        `waiting:${task.id}`,
        `I need your help with "${task.instruction}": ${reason}. Tell me how to proceed and I will continue.`,
      );
    });

    // Connect Telegram controller
    if (config.telegram.botToken && config.telegram.ownerId) {
      telegram = createTelegramController(config.telegram, async (message) => {
        const primaryBot = bots.values().next().value;
        // Human-in-the-loop: a reply to a WAITING_FOR_INPUT objective is
        // guidance for that task, not a new competing objective.
        const waiting = taskExecutor.getWaitingTask?.();
        const isControl = /^[/!]/.test(message)
          || /^(stop|cancel|pause|resume|status|health|inventory|inv|where|position|coords?)\b/i.test(message.trim());
        if (waiting && !isControl) {
          const resumed = taskExecutor.respondToInput(message);
          if (resumed) {
            return `Thanks — applying your guidance and resuming the original objective.`;
          }
        }
        return dispatchCommand(message, {
          bot: primaryBot,
          telegram,
          username: "Owner",
          npcController: autonomyControllers.values().next().value ?? null,
        });
      });
    } else {
      logger.info(
        "Telegram integration disabled; configure TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID to enable it",
      );
    }

    logger.info(
      {
        minecraftConfigured: bots.size > 0,
        telegramConfigured: telegram !== undefined,
        providerConfigured:
          config.providers.provider === "ollama" ||
          config.providers.openRouterApiKey !== undefined ||
          config.providers.groqApiKey !== undefined ||
          config.providers.googleApiKey !== undefined ||
          config.providers.huggingFaceApiKey !== undefined,
      },
      "Minecraft AI Squad autonomous engine initialized",
    );
    if (config.dashboard.enabled) {
      const primaryBot = bots.values().next().value;
      dashboard = createDashboard({
        port: config.dashboard.port,
        bot: primaryBot,
        getBot: () => bots.values().next().value,
        taskExecutor,
        healthMonitor,
        getConnectionSnapshot: () => primarySupervisor()?.snapshot?.() ?? null,
      });
      logger.info(
        { port: config.dashboard.port },
        "Local dashboard API enabled",
      );
    }

  } catch (error) {
    logger.fatal({ err: error }, "Application startup failed");
    await shutdownCoordinator.shutdown("STARTUP_FAILED", 1);
    process.exit(1);
  }
}

void start();
