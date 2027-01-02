#!/usr/bin/env node
import { runContextPaneViewer } from "../dist/rex-context-pane.mjs";

const code = runContextPaneViewer(process.argv);
process.exit(code === 0 ? undefined : code);