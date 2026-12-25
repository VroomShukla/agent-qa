const jsonOnlyOptions = {
  "--json": { name: "json", flag: true },
};

const configureOptions = {
  "--provider": { name: "provider" },
  "--model": { name: "model" },
  "--endpoint": { name: "endpoint" },
  "--json": { name: "json", flag: true },
};

const browserMapSpec = {
  options: {
    "--timeout": { name: "timeout" },
    "--json": { name: "json", flag: true },
  },
  positionals: 4,
  requiredPositionals: 4,
};

export const COMMAND_ARGUMENT_SPECS = Object.freeze({
  init: { options: {}, positionals: 0 },
  setup: {
    options: {
      "--agent": { name: "agent" },
      "--server-command": { name: "serverCommand" },
      "--enable-prompt-capture": { name: "enablePromptCapture", flag: true },
      "--json": { name: "json", flag: true },
    },
    positionals: 0,
  },
  doctor: {
    options: {
      "--agent": { name: "agent" },
      "--json": { name: "json", flag: true },
    },
    positionals: 0,
  },
  integrations: { options: {}, positionals: 1 },
  "integrations list": { options: jsonOnlyOptions, positionals: 0 },
  "integrations status": { options: jsonOnlyOptions, positionals: 1 },
  "integrations doctor": { options: jsonOnlyOptions, positionals: 1 },
  "integrations install": { options: jsonOnlyOptions, positionals: 1 },
  "integrations remove": { options: jsonOnlyOptions, positionals: 1 },
  tasks: { options: {}, positionals: 1 },
  "tasks enable": { options: jsonOnlyOptions, positionals: 0 },
  "tasks disable": { options: jsonOnlyOptions, positionals: 0 },
  "tasks status": { options: jsonOnlyOptions, positionals: 0 },
  "tasks list": { options: jsonOnlyOptions, positionals: 0 },
  "tasks show": { options: jsonOnlyOptions, positionals: 1, requiredPositionals: 1 },
  "tasks add": {
    options: {
      "--session": { name: "session" },
      "--agent": { name: "agent" },
      "--json": { name: "json", flag: true },
    },
    positionals: Infinity,
  },
  requirements: { options: {}, positionals: 1 },
  "requirements configure": { options: configureOptions, positionals: 0 },
  "requirements generate": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "requirements list": { options: jsonOnlyOptions, positionals: 0 },
  "requirements show": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "requirements validate": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "requirements approve": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "requirements status": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  verify: { options: {}, positionals: 1 },
  "verify plan": {
    options: {
      "--from": { name: "from" },
      "--json": { name: "json", flag: true },
    },
    positionals: 1,
    requiredPositionals: 1,
  },
  "verify map": {
    options: {
      "--timeout": { name: "timeout" },
      "--env": { name: "env", repeat: true },
      "--json": { name: "json", flag: true },
    },
    positionals: 4,
    requiredPositionals: 4,
  },
  "verify browser": browserMapSpec,
  "verify browser map": browserMapSpec,
  "verify run": {
    options: {
      "--allow-test": { name: "allowTest", repeat: true },
      "--allow-browser": { name: "allowBrowser", repeat: true },
      "--allow-server": { name: "allowServer", flag: true },
      "--json": { name: "json", flag: true },
    },
    positionals: 1,
    requiredPositionals: 1,
  },
  "verify show": { options: jsonOnlyOptions, positionals: 1, requiredPositionals: 1 },
  "verify completion": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "verify discover": { options: jsonOnlyOptions, positionals: 0 },
  "verify author": { options: {}, positionals: 1 },
  "verify author configure": { options: configureOptions, positionals: 0 },
  "verify propose": {
    options: {
      "--include": { name: "include", repeat: true },
      "--preview": { name: "preview", flag: true },
      "--allow-cloud": { name: "allowCloud", flag: true },
      "--json": { name: "json", flag: true },
    },
    positionals: 1,
    requiredPositionals: 1,
  },
  "verify proposals": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
  "verify proposal": { options: {}, positionals: 1 },
  "verify proposal show": {
    options: jsonOnlyOptions,
    positionals: 2,
    requiredPositionals: 2,
  },
  "verify proposal accept": {
    options: jsonOnlyOptions,
    positionals: 2,
    requiredPositionals: 2,
  },
  "verify proposal reject": {
    options: {
      "--reason": { name: "reason", allowEmpty: true },
      "--json": { name: "json", flag: true },
    },
    positionals: 2,
    requiredPositionals: 2,
  },
  "verify coverage": {
    options: jsonOnlyOptions,
    positionals: 1,
    requiredPositionals: 1,
  },
});
