import io.github.psd2live.agent.AgentMcpConfig;
import io.github.psd2live.agent.AgentMcpService;
import io.github.psd2live.agent.AgentToolProfile;
import io.github.psd2live.application.WorkspaceOperations;
import io.github.psd2live.application.WorkspacePhysicsPresetLibrary;
import io.github.psd2live.ui.state.DesktopWorkspace;
import io.github.psd2live.ui.state.PSD2LiveViewModel;
import java.nio.file.Path;

// One private workspace per lease. No GUI, global editor lock or persisted MCP settings.
public final class Agent2LiveMcp {
    public static void main(String[] args) throws Exception {
        var root = Path.of(System.getenv("PSD2LIVE_WORK_DIR"));
        var config = new AgentMcpConfig("127.0.0.1", 0, System.getenv("PSD2LIVE_MCP_TOKEN"),
            AgentToolProfile.CORE, 96L * 1024 * 1024);
        try (var model = new PSD2LiveViewModel();
             var workspace = new DesktopWorkspace(model, root.resolve("workspace"));
             var operations = new WorkspaceOperations(workspace, WorkspacePhysicsPresetLibrary.Companion.getShared());
             var service = new AgentMcpService(workspace, config, operations, null)) {
            model.attachWorkspace(workspace);
            System.out.println("AGENT2LIVE_MCP_PORT=" + service.start().getPort());
            System.out.flush();
            // A sidecar crash closes the pipe too.
            System.in.read();
        }
        System.exit(0);
    }
}
