import type { FastifyReply, FastifyRequest } from "fastify";
import { AuditLogRepository } from "@infra/audit/audit-log.repository.js";
import { SystemMonitorService } from "@infra/monitoring/system-monitor.service.js";
import { DeploymentsService } from "@modules/deployments/services/deployments.service.js";
import { ExecutionService } from "@modules/execution/services/execution.service.js";
import { ProjectsService } from "@modules/projects/services/projects.service.js";

export class DashboardController {
  private readonly projects = new ProjectsService();
  private readonly execution = new ExecutionService();
  private readonly deployments = new DeploymentsService();
  private readonly audit = new AuditLogRepository();
  private readonly monitor = new SystemMonitorService();

  async index(request: FastifyRequest, reply: FastifyReply) {
    const [projects, runtime, deployments, events, metrics] = await Promise.all([
      this.projects.listOverview(),
      this.execution.listStatuses().catch(() => []),
      this.deployments.list(),
      this.audit.list(),
      this.monitor.getDashboard()
    ]);

    return reply.view("pages/dashboard/index", {
      title: "Command",
      csrfToken: request.currentSession?.csrfToken,
      currentUser: request.currentUser,
      projects,
      runtime,
      deployments: deployments.slice(0, 30),
      events: events.slice(0, 200),
      metrics
    });
  }
}
