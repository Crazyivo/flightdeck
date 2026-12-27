import { test } from 'node:test'
import accelerator from '../accelerator/server.js'
import * as advisor from '../accelerator/gui/advisor.ts'
import autopilot from '../autopilot/server.js'
import swarm from '../swarm/server.js'
import cortex from '../cortex/server.js'
import injector from '../injector/server.js'
import { exercise } from './flow.mjs'

test('Maximum, AutoPilot and Swarm share a quiet turn and reject an incomplete second opinion', () =>
  exercise([accelerator, autopilot, swarm, cortex, injector], advisor))

test('reversing the accounting hooks preserves title, worker and next-turn compaction charges', () =>
  exercise([injector, cortex, swarm, autopilot, accelerator], advisor))
