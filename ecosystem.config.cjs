module.exports = {
  apps: [
    {
      name: "lumora-ai-backend",
      script: "src/server.js",
      cwd: __dirname,
      instances: 1, // keep 1: results/uploads are local files and cleanup runs in-process
      exec_mode: "fork",
      autorestart: true,
      max_memory_restart: "500M",
      kill_timeout: 10000,
      env: { NODE_ENV: "production" }, // other settings come from .env
      out_file: "./logs/out.log",
      error_file: "./logs/error.log",
      time: true,
      merge_logs: true,
    },
  ],
};
