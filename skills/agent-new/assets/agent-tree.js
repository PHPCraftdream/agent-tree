#!/usr/bin/env node
import { dispatch, handleCliError } from './commands/dispatch.js';

try {
  dispatch();
} catch (error) {
  handleCliError(error);
}
