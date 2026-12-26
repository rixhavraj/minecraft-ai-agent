import { logger } from '../utils/logger.js';

const FOOD_PRIORITY = [
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_salmon',
  'cooked_cod',
  'bread',
  'baked_potato',
  'carrot',
  'potato',
  'apple',
  'sweet_berries',
  'melon_slice',
  'beetroot',
  'golden_carrot',
  // Emergency-only fallback. It is edible but can apply Hunger, so it stays
  // below all normal food and is selected only when hunger is critical.
  'rotten_flesh',
];

const HOSTILE_MOBS = new Set([
  'blaze',
  'cave_spider',
  'creeper',
  'drowned',
  'enderman',
  'endermite',
  'evoker',
  'ghast',
  'guardian',
  'hoglin',
  'husk',
  'magma_cube',
  'phantom',
  'piglin_brute',
  'pillager',
  'ravager',
  'silverfish',
  'skeleton',
  'slime',
  'spider',
  'vex',
  'vindicator',
  'warden',
  'witch',
  'wither_skeleton',
  'zoglin',
  'zombie',
  'zombie_villager',
]);

const FOOD_ORDER = new Map(FOOD_PRIORITY.map((name, index) => [name, index]));

function distanceBetween(first, second) {
  if (!first || !second) return Infinity;
  const { x, y, z } = first;
  const dx = x - second.x;
  const dy = y - second.y;
  const dz = z - second.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function timePhase(timeOfDay) {
  if (timeOfDay == null) return null;
  const time = ((timeOfDay % 24000) + 24000) % 24000;
  if (time < 12000) return 'day';
  if (time < 13000) return 'dusk';
  if (time < 23000) return 'night';
  return 'dawn';
}

function countItem(bot, name) {
  return bot.inventory.items()
    .filter((item) => item.name === name)
    .reduce((total, item) => total + item.count, 0);
}

export class SurvivalController {
  constructor(bot, {
    onEvent = () => {},
    // Threat checks must be faster than a normal work-planning cycle.
    intervalMs = 1000,
    hungerThreshold = 14,
    criticalHealth = 6,
    threatRadius = 8,
    alertCooldownMs = 300_000,
    taskExecutor = null,
    now = Date.now,
  } = {}) {
    this.bot = bot;
    this.onEvent = onEvent;
    this.intervalMs = intervalMs;
    this.hungerThreshold = hungerThreshold;
    this.criticalHealth = criticalHealth;
    this.threatRadius = threatRadius;
    this.alertCooldownMs = alertCooldownMs;
    this.taskExecutor = taskExecutor;
    this.now = now;
    this.timer = undefined;
    this.busy = false;
    this.lastAlerts = new Map();
    this.lastDefenseAt = 0;
    this.lastEmergencyAt = 0;
    this.lastFoodSearchAt = 0;
    this.previousHealth = null;
    this.episode = null;
    this.eventBus = null;
    this.decisionController = null;
    this.onDeath = () => this.handleDeath();
    this.onRespawn = () => {
      this.episode = null;
      this.publish('SURVIVAL_RECOVERED', { health: this.bot.health ?? null }, 1);
      this.emit(`${this.bot.username} respawned; survival monitoring resumed.`);
      // Restore the paused objective only after vitals have stabilised.
      const resumeTimer = setTimeout(() => {
        if (this.taskExecutor?.isEmergencyStopped) return;
        if ((this.bot.health ?? 20) < 12) return;
        if (this.taskExecutor?.canResumeObjective?.() === false) return;
        this.taskExecutor?.resumePausedObjective?.({ reason: 'PLAYER_RESPAWNED' });
      }, 2_000);
      resumeTimer.unref?.();
    };
  }

  start() {
    if (this.timer) return;
    this.bot.on?.('death', this.onDeath);
    this.bot.on?.('respawn', this.onRespawn);
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.bot.removeListener?.('death', this.onDeath);
    this.bot.removeListener?.('respawn', this.onRespawn);
  }

  handleDeath() {
    this.bot.pathfinder?.setGoal(null);
    // Preserve the user's checkpoint across death instead of destroying it.
    if (typeof this.taskExecutor?.pauseActiveTask === 'function') {
      this.taskExecutor.pauseActiveTask('PLAYER_DIED');
    } else {
      this.taskExecutor?.cancelCurrent?.('PLAYER_DIED');
    }
    this.episode = null;
    this.emit(`${this.bot.username} died; active work paused and checkpoint preserved for respawn recovery.`);
  }

  isSurvivalRecoveryActive() {
    const task = this.taskExecutor?.activeTask;
    return Boolean(task && task.issuerName === 'Survival' && /^(escape danger|defend nearby threats)$/.test(String(task.instruction).trim().toLowerCase()));
  }

  /**
   * Pause ordinary work when the executor supports cooperative pause. Legacy
   * executors without pause fall back to cancellation.
   */
  interruptOrdinaryWork(reason = 'SURVIVAL_INTERRUPT') {
    if (this.isSurvivalRecoveryActive()) return;
    if (typeof this.taskExecutor?.pauseActiveTask === 'function') this.taskExecutor.pauseActiveTask(reason);
    else this.taskExecutor?.cancelCurrent?.(reason);
  }

  setEventBus(eventBus) {
    this.eventBus = eventBus;
  }

  setDecisionController(decisionController) {
    this.decisionController = decisionController;
  }

  publish(type, payload = {}, priority = 2) {
    try {
      this.eventBus?.publish?.(type, { priority, episodeId: this.episode?.id ?? null, payload });
    } catch {
      /* observation publishing must never break survival */
    }
  }

  snapshot() {
    const position = this.bot.entity?.position;
    const nearbyHostiles = Object.values(this.bot.entities ?? {})
      .filter((entity) => entity.type === 'mob'
        && HOSTILE_MOBS.has(entity.name)
        && distanceBetween(position, entity.position) <= this.threatRadius)
      .map((entity) => ({
        name: entity.name,
        distance: Number(distanceBetween(position, entity.position).toFixed(1)),
      }));
    const foods = this.bot.inventory.items()
      .filter((item) => FOOD_ORDER.has(item.name))
      .reduce((counts, item) => {
        counts[item.name] = (counts[item.name] ?? 0) + item.count;
        return counts;
      }, {});
    const rawTimeOfDay = this.bot.time?.timeOfDay;
    const timeOfDay = Number.isFinite(rawTimeOfDay) ? rawTimeOfDay : null;

    return {
      health: Number.isFinite(this.bot.health) ? this.bot.health : null,
      hunger: Number.isFinite(this.bot.food) ? this.bot.food : null,
      food: foods,
      timeOfDay,
      timePhase: timePhase(timeOfDay),
      nearbyHostiles,
    };
  }

  async tick() {
    if (this.busy || !this.bot.entity) return;
    this.busy = true;
    try {
      const state = this.snapshot();
      if (this.decisionController) {
        // The decision controller is authoritative for threat response. The
        // survival controller only observes here (and still handles eating).
        this.decisionController.observe(state);
      } else {
        this.monitorThreats(state);
      }
      this.previousHealth = state.health;
      if (state.health != null && state.health <= this.criticalHealth) {
        if (!this.decisionController) {
          // Never cancel our own escape navigation: when an escape task is
          // already running, clearing the pathfinder goal every second is what
          // previously caused the bot to stand still and die.
          if (!this.isSurvivalRecoveryActive()) this.bot.pathfinder?.setGoal(null);
          this.interruptOrdinaryWork('CRITICAL_HEALTH');
          this.dispatchEmergency('escape danger', 'critical health');
          this.publish('HEALTH_CRITICAL', { health: state.health, hunger: state.hunger }, 0);
        }
        this.emitThrottled(
          'critical-health',
          `${this.bot.username} has critical health (${state.health}/20); active work was paused and escape was dispatched.`,
        );
      } else {
        this.lastAlerts.delete('critical-health');
      }

      if (state.hunger == null || state.hunger > this.hungerThreshold) {
        this.lastAlerts.delete('no-food');
        return;
      }

      const food = this.selectFood(state.hunger);
      if (!food) {
        this.emitThrottled(
          'no-food',
          `${this.bot.username} is hungry (${state.hunger}/20) and has no suitable food available for its current hunger level.`,
        );
        this.requestFood(state.hunger);
        return;
      }
      this.lastAlerts.delete('no-food');

      const hungerBefore = state.hunger;
      const countBefore = countItem(this.bot, food.name);
      await this.bot.equip(food, 'hand');
      await this.bot.consume();

      const hungerAfter = Number.isFinite(this.bot.food) ? this.bot.food : null;
      const countAfter = countItem(this.bot, food.name);
      if (hungerAfter != null && hungerAfter > hungerBefore) {
        this.emit(`${this.bot.username} ate ${food.name}; hunger ${hungerBefore} -> ${hungerAfter}/20.`);
      } else if (countAfter < countBefore) {
        this.emit(`${this.bot.username} consumed ${food.name}, but hunger restoration was not observed (${hungerBefore} -> ${hungerAfter ?? 'unknown'}/20).`);
      } else {
        this.emit(`${this.bot.username}'s food action was not verified; hunger remains ${hungerAfter ?? 'unknown'}/20.`);
      }
    } catch (error) {
      logger.warn({ err: error, username: this.bot.username }, 'Survival food or monitoring action failed');
      this.emitThrottled(
        'food-action-failed',
        `${this.bot.username} could not complete its survival food action.`,
      );
    } finally {
      this.busy = false;
    }
  }

  monitorThreats(state) {
    const nearest = state.nearbyHostiles
      .slice()
      .sort((first, second) => first.distance - second.distance)[0];
    const episodeUpdate = this.trackEpisode(nearest);
    if (episodeUpdate.detected) this.publish('THREAT_DETECTED', episodeUpdate.detected, 1);
    if (episodeUpdate.approaching) this.publish('THREAT_APPROACHING', episodeUpdate.approaching, 1);
    if (episodeUpdate.disappeared) this.publish('THREAT_DISAPPEARED', episodeUpdate.disappeared, 3);
    if (!nearest) {
      this.lastAlerts.delete('nearby-hostile');
      return;
    }
    this.emitThrottled(
      'nearby-hostile',
      `${this.bot.username} detected nearby hostile mob ${nearest.name} (${nearest.distance} blocks).`,
    );
    const emergencyRange = nearest.name === 'creeper' ? 4 : 4;
    const entity = Object.values(this.bot.entities ?? {})
      .filter((candidate) => candidate.name === nearest.name && candidate.position)
      .sort((a, b) => distanceBetween(this.bot.entity?.position, a.position) - distanceBetween(this.bot.entity?.position, b.position))[0];
    const recentlyDamaged = this.previousHealth != null && state.health != null && state.health < this.previousHealth;
    const targetingBot = entity && ((entity.target && (entity.target === this.bot.entity || (this.bot.entity?.id != null && entity.target.id === this.bot.entity.id))) || (entity.metadata?.target != null && entity.metadata.target === this.bot.entity?.id));
    const activeAttack = recentlyDamaged || targetingBot || nearest.distance <= emergencyRange;
    if (activeAttack) {
      // Preserve the escape task's own navigation goal.
      if (!this.isSurvivalRecoveryActive()) this.bot.pathfinder?.setGoal(null);
      this.interruptOrdinaryWork('THREAT_ATTACK');
      // Proximity alone is not an attack. Preempt only on verified damage,
      // a mob targeting the bot, or a genuinely immediate creeper/melee threat.
      this.dispatchEmergency('escape danger', `${nearest.name} at ${nearest.distance} blocks`);
      this.emitThrottled('combat-preemption', `${this.bot.username} paused its current task because ${nearest.name} is dangerously close.`);
    }
    if (activeAttack && this.taskExecutor && !this.taskExecutor.activeTask && !(this.taskExecutor.queue?.length) && this.now() - this.lastDefenseAt >= this.alertCooldownMs) {
      this.lastDefenseAt = this.now();
      const submitDefense = typeof this.taskExecutor.submitSurvivalTask === 'function'
        ? this.taskExecutor.submitSurvivalTask('defend nearby threats', 20, { idempotencyKey: 'survival:defend', cooldownMs: this.alertCooldownMs })
        : this.taskExecutor.submitCommand('defend nearby threats', 20, 'Survival');
      void Promise.resolve(submitDefense).catch((error) => {
        logger.warn({ err: error, username: this.bot.username }, 'Automatic survival defense dispatch failed');
      });
      this.emit(`Survival dispatched a defense task for nearby ${nearest.name}.`);
    }
  }

  /**
   * Threat episodes: repeated observations of the same encounter update one
   * episode instead of spawning a new escape objective for each observation.
   */
  trackEpisode(nearest) {
    const now = this.now();
    if (!nearest) {
      if (this.episode && now - this.episode.lastSeenAt >= 5_000) {
        const disappeared = { ...this.episode };
        this.episode = null;
        return { disappeared };
      }
      return {};
    }
    if (!this.episode) {
      this.episode = {
        id: `threat_${now}_${nearest.name}`,
        name: nearest.name,
        firstSeenAt: now,
        lastSeenAt: now,
        distance: nearest.distance,
        minDistance: nearest.distance,
      };
      return { detected: { ...this.episode } };
    }
    const previousDistance = this.episode.distance;
    this.episode.lastSeenAt = now;
    this.episode.distance = nearest.distance;
    this.episode.minDistance = Math.min(this.episode.minDistance, nearest.distance);
    if (nearest.distance < previousDistance) {
      return { approaching: { ...this.episode, previousDistance } };
    }
    return {};
  }

  requestFood(hunger) {
    if (!this.taskExecutor || this.now() - this.lastFoodSearchAt < 45_000) return;
    const active = this.taskExecutor.activeTask;
    if (active?.issuerName === 'Survival' && /food|eat|hunt/i.test(String(active.instruction ?? ''))) return;
    const ownerIsWorking = active && !['Autonomy', 'CognitiveLoop', 'NPCBehaviour', 'Survival'].includes(active.issuerName);
    if (ownerIsWorking && hunger > 6) return;
    if (ownerIsWorking && hunger <= 6) this.interruptOrdinaryWork('HUNGER_CRITICAL');
    this.lastFoodSearchAt = this.now();
    const priority = hunger <= 6 ? 80 : 10;
    const submit = typeof this.taskExecutor.submitSurvivalTask === 'function'
      ? this.taskExecutor.submitSurvivalTask('find food and eat', priority, { idempotencyKey: 'survival:food', cooldownMs: 45_000 })
      : this.taskExecutor.submitCommand?.('find food and eat', priority, 'Survival');
    void Promise.resolve(submit).catch((error) => {
      logger.warn({ err: error, username: this.bot.username }, 'Hungry bot could not start a food search');
    });
    this.emit(`${this.bot.username} is hungry (${hunger}/20) with no food, so it is searching for food.`);
  }

  dispatchEmergency(instruction, reason) {
    if (!this.taskExecutor || this.now() - this.lastEmergencyAt < 15_000) return;
    this.lastEmergencyAt = this.now();
    const metadata = {
      idempotencyKey: `survival:${instruction}:${this.episode?.id ?? 'unscoped'}`,
      episodeId: this.episode?.id ?? null,
      cooldownMs: 30_000,
    };
    const submit = typeof this.taskExecutor.submitSurvivalTask === 'function'
      ? this.taskExecutor.submitSurvivalTask(instruction, 100, metadata)
      : this.taskExecutor.submitCommand(instruction, 100, 'Survival');
    void Promise.resolve(submit).catch((error) => {
      logger.warn({ err: error, username: this.bot.username, instruction }, 'Emergency survival action failed to dispatch');
    });
    this.emit(`Survival dispatched ${instruction} because of ${reason}.`);
  }

  selectFood(hunger) {
    const available = this.bot.inventory.items()
      .filter((item) => FOOD_ORDER.has(item.name))
      .filter((item) => item.name !== 'golden_carrot' || hunger <= 6)
      .filter((item) => item.name !== 'rotten_flesh' || hunger <= 6);
    return available.sort((first, second) => FOOD_ORDER.get(first.name) - FOOD_ORDER.get(second.name))[0];
  }

  emitThrottled(key, message) {
    const lastSent = this.lastAlerts.get(key);
    if (lastSent != null && this.now() - lastSent < this.alertCooldownMs) return;
    this.lastAlerts.set(key, this.now());
    this.emit(message);
  }

  emit(message) {
    try {
      this.onEvent(message);
    } catch (error) {
      logger.warn({ err: error, username: this.bot.username }, 'Survival event handler failed');
    }
  }
}
