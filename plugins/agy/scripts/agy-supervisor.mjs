// SPDX-License-Identifier: Apache-2.0
/** @file Starts the supervisor of one attempt, which gets its right to start through an inherited pipe and from nowhere else. */

import process from 'node:process';
import { NO_ISOLATION } from './lib/job-supervisor.mjs';
import { superviseInherited } from './lib/supervisor-entry.mjs';

process.exitCode = await superviseInherited({ isolation: NO_ISOLATION });
