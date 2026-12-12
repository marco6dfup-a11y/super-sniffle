FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node server.cjs ./
COPY --chown=node:node public/ ./public/
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "server.cjs"]
