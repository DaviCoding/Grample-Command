import type { FastifyReply, FastifyRequest } from "fastify";

export class AuditController {
  async index(_request: FastifyRequest, reply: FastifyReply) {
    return reply.redirect("/#audit");
  }
}
