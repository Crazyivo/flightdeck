import { test } from 'node:test'
import accelerator from '../accelerator/server.js'
import autopilot from '../autopilot/server.js'
import swarm from '../swarm/server.js'
import { exercise } from './flow.mjs'

test('Maximum, AutoPilot and Swarm share a quiet turn and reject an incomplete second opinion', () =>
  exercise([accelerator, autopilot, swarm]))
