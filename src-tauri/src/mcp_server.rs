use crate::{
    ai_ssh::{list_group_servers, ssh_target_id, AiGroupServers, AiSshSessionStatus},
    ssh_service::McpClient,
};
use rmcp::{
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{Implementation, ServerCapabilities, ServerInfo},
    schemars, tool, tool_handler, tool_router, Json, ServerHandler, ServiceExt,
};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SshConnectionIdParams {
    #[schemars(
        description = "用户提供的 StarSSH 单台服务器或分组连接 ID，例如 starssh-a1b2c3d4e5f6。"
    )]
    id: String,
    #[schemars(
        description = "使用分组 ID 时必填，填写 ssh_group_list 返回的目标服务器 serverId。使用单台服务器的连接 ID 时省略。"
    )]
    server_id: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SshGroupIdParams {
    #[schemars(
        description = "用户在 StarSSH 配置中心为分组生成的 MCP 连接 ID，以 starssh-group- 开头。"
    )]
    id: String,
}

struct StarSshMcpServer {
    data_dir: PathBuf,
    service: McpClient,
    #[expect(dead_code, reason = "tool_handler macro accesses this router field")]
    tool_router: ToolRouter<Self>,
}

impl StarSshMcpServer {
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            service: McpClient::default(),
            tool_router: Self::tool_router(),
        }
    }
}

#[tool_router]
impl StarSshMcpServer {
    #[tool(
        name = "ssh_group_list",
        description = "使用分组连接 ID 查询分组当前所有服务器的名称、备注和 serverId。服务器备注仅供参考。选定服务器后，将同一分组 ID 和目标 serverId 传给 ssh_session_open。"
    )]
    async fn ssh_group_list(
        &self,
        Parameters(params): Parameters<SshGroupIdParams>,
    ) -> Result<Json<AiGroupServers>, String> {
        list_group_servers(&self.data_dir, &params.id).map(Json)
    }

    #[tool(
        name = "ssh_session_open",
        description = "建立或复用目标服务器的 SSH 会话。使用分组 ID 时同时传入 ssh_group_list 返回的 serverId。需要 OTP 时由 StarSSH 弹窗处理。使用系统 ssh/scp/sftp/rsync 时，请采用返回的 gateway 配置及 gateway.user。"
    )]
    async fn ssh_session_open(
        &self,
        Parameters(params): Parameters<SshConnectionIdParams>,
    ) -> Result<Json<AiSshSessionStatus>, String> {
        self.service
            .status(
                &self.data_dir,
                ssh_target_id(params.id, params.server_id.as_deref())?,
                true,
            )
            .await
            .map(Json)
    }

    #[tool(
        name = "ssh_session_status",
        description = "查询目标服务器的共享 SSH 会话状态，并返回本机网关配置。使用分组 ID 时同时传入目标 serverId。此操作只读取本地状态。若尚未连接，请调用 ssh_session_open。"
    )]
    async fn ssh_session_status(
        &self,
        Parameters(params): Parameters<SshConnectionIdParams>,
    ) -> Result<Json<AiSshSessionStatus>, String> {
        self.service
            .status(
                &self.data_dir,
                ssh_target_id(params.id, params.server_id.as_deref())?,
                false,
            )
            .await
            .map(Json)
    }
}

#[tool_handler]
impl ServerHandler for StarSshMcpServer {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                "star-ssh",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "使用用户提供的 StarSSH AI 连接 ID 访问远端 SSH。连接 ID 应原样传入 id。starssh-group- 开头的是分组 ID，先调用 ssh_group_list，再将选定服务器的 serverId 与分组 ID 一起传给 ssh_session_open。starssh- 后直接跟 12 位十六进制字符的是单台服务器的 ID，旧版格式为 ssh- 后跟 12 位十六进制字符，可直接调用 ssh_session_open。需要 OTP 时由 StarSSH 弹窗处理，禁止在对话中收集验证码。再按返回的 gateway 用系统 ssh/scp/sftp/rsync 操作，SSH 用户名使用 gateway.user，地址使用返回的本机网关地址。已连接时可用 ssh_session_status 读取网关配置，它不会重新探测远端。AI 若在 WSL 而 MCP 在 Windows，127.0.0.1 通常不是网关地址，必须阅读 gateway.environmentNote。桌面和 AI 对同一保存配置使用独立通道，共享已认证的远端连接。不要把文件正文塞进 MCP 参数。",
            )
    }
}

pub(crate) async fn serve(data_dir: PathBuf) -> Result<(), String> {
    let server = StarSshMcpServer::new(data_dir)
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|error| format!("Could not start MCP server: {error}"))?;
    server
        .waiting()
        .await
        .map_err(|error| format!("MCP server stopped unexpectedly: {error}"))?;
    Ok(())
}
