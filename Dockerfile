# Build stage
FROM node:24-alpine AS builder

WORKDIR /app

# Copy package files (skip the docs workspace — it's not needed to build the app)
COPY package*.json ./
RUN npm ci --workspaces=false

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Production stage
FROM node:24-alpine AS production

WORKDIR /app

# The API bundle is self-contained (all dependencies are inlined at build time;
# it only uses Node.js builtins), so no npm ci is needed in production.
COPY package*.json ./

# Copy built files from builder
COPY --from=builder /app/dist ./dist

# Create non-root user
RUN addgroup -g 1001 -S nodejs
RUN adduser -S nodejs -u 1001

# Change ownership of the app directory
RUN chown -R nodejs:nodejs /app
USER nodejs

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const port = process.env.MIKROMEET_PORT || process.env.PORT || '3000'; fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

# Start the server
CMD ["node", "dist/api/mikromeet.mjs"]
