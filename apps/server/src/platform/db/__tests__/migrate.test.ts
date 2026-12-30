import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 已应用的迁移文件必须保持字节不变：数据库记录了首次应用时的 sha256，
// 改写旧文件会让已升级的数据库因 checksum 不匹配而无法启动。
// 新增迁移时在表中追加条目；修改任何已收录版本都会在这里失败。
const checksumByVersion: Record<string, string> = {
  '0001_init': '4afaea28b4503f5fdb94e264a5a07ec0f4f0ae1a37f927ec73349ba11e3056cb',
  '0002_core_domain': 'bca7464e7e2a8126fc709c187026cdbdd14cde880451c09b790259182d712f0c',
  '0003_prompt_art': 'cbe0d555399809f0cc46ca86a4b33c1d2bc7e4b38ab1379ac777a5575696eb70',
  '0004_backups': '5f1b423ee859c65836a3e2e68f9deee269f90541d748726672363510ac5992cd',
  '0005_normalize_seedream_base_url': '42c8881a52fa9891b39a9f36532d8b06cdfad5692fcd7ae35b547e7c4bc96766',
  '0006_generation_failure_diagnostics': 'd2e5c063e94f45b40402d02bf748054b7f92963ba9e29b4fab0a2a7fb1ce11e2',
  '0007_repair_stuck_generating_projects': 'c31c4c230aa396f287eb2073b983c488bb41c80df6b7ba48f6b62f75249c4319',
  '0008_agent_runtime': 'ff7e1de53ba444dc7849b4edb9c9c16da35264bb5b04000fb74a6efd399b411c',
  '0009_live2d_documents': '99a98e8dcaea24fdb0ff0eae4f46291b45062b4d74fb03fb91553d937909bc36',
  '0010_agent_sandbox_runs': '8679db84a94161d89390a75f45ed5b3a45f5b5f1b0d59b3ddcb834b04ff0e5d8',
  '0011_agent_orchestration': '471dc4e95438a1a0aaa58a404fefba9c63691ea9762b4721e5e2d13c44cbfb97',
  '0012_agent_approval_proofs': '64262994b551e59537af98ffc71ea56b950ee590207d7119b7722f2e603a168c',
  '0013_agent_skills': 'f0d0c560b327903f84b54f8952e53d0c8bb9c2f8881bbb6296681ec288799d72',
  '0014_agent_persistence': 'f4991a448ea982b2606698b1aaeb46ae824a2d3856cae4638ea68de96d9be0d9',
  '0015_tool_sources': '643d69e6450f4c43fd42cdb2c5d2647dd6e52a09eb457f6c94fd058b27d164ea',
  '0016_agent_run_inputs': '0a03f0eaef86a490e045bb39aa59f8ba8fbd4cf9020ec7449cbd9cb1aebdd759',
  '0017_skill_approval_audit': '5f6b320471cddc029043aca31968265086b4ce0866a733c3af3d7bcf1d3a12ad',
  '0018_live2d_preparation': '6b48a4528758911438f91ab1836c8b3d2243cafa29730848574cb35737be8c76',
  '0019_live2d_layers': '068fccf53ec8d711eb2d50c3c379050ebb5c5a512bdcd91192c08a448f26be4e',
  '0020_agent_session_state': '4d369b9d5e2168fe7291a8765bdc1bd4de9f9be1e8ec63b419b9fa6b7ffc1733',
  '0021_agent_session_memory': 'bcfbf7178855c1483e7258adc52d13bc68657ff09e602106b03949972fb0eb85',
  '0022_agent_multi_session': 'ce52c47fcbf556fd5a933b6d343236e6ae19c89e4d445a55fe7eef3b41c5fcb6',
  '0023_extensions': '218c96de9f2fb86fd4bbb9f9af5deb27d8c032a4868682325019a87cc4ce89b6',
  '0024_external_agents': '26b278dfc7f110b782e8070b2e818d82b84d363613a348804deabefcce830c10',
  '0025_permissions': 'e15695dd33bf8fced24d6472fa4fc809ed16ec560a15437eef4f9427de137de6',
  '0026_extension_columns': '32807e03983fde355377c5999617f768ca9dd3e250653e942400c14bee90d784',
  '0027_pet_core': '159a5717886046eb7f9149dee6d2f8afd7dba1cc11e1d4f10afa1332c0fcdad6',
  '0028_model_artifact_sources': '6f23fbea3935e3de10cea6182f269d1977b38af4492d4561a6a1239c2e30b317',
  '0029_pet_model_imports': '6ae531827407711d708885b309ce3a9ba734474c3f89338a9d334c8f604b8c68',
  '0030_pet_launch_cas': 'f0ddd5867feaac801208807ade2a4f924a6e97bc618ee43ad97ec6474a4f174b',
  '0031_pet_launch_result': '193101d409b8adf46f728c3f7d42735aea144cc4efac3234074c64cfeaa0579f',
  '0032_pet_memory': '3825b1d00510619a5d7fec4d4d13301614408437978b0143d86c13ee95e62208',
  '0033_external_tasks': '65bfa3dfb83229b66b7672088786373d5fa8743f9a8ac74638e0dbbe1c2877ac',
  '0034_remove_agent_approval_proofs': '6f623aee0a2d28feccf576a80e797834372da8d494936757ff8ab2da2fefc186',
  '0035_agent_tool_diagnostics': '86765dbd77ba50ff1347324a04caa4f978492475cf72d0da6a6a7de145ae359b',
  '0036_provider_invocation_cache': 'd68e3bb69f8d32233ec2dbf1ff34e3f1b92a524d8f52ef821320da9dcd23db3c',
  '0037_pet_model_update': 'd2ea654276188c1a787186be1e36210ffd96a8f49ab016c1804b21daebcc0971',
  '0038_rename_agent_session_entrypoint': '1120a8014b92f31732eac3bddbfdc2830ab9bf07d96db0c95b8bfb41c7655c4c',
  '0039_rename_skill_approval_trigger': '0f036f535f6ab6c89bd73ba632cb8f1f2cdb60d5eb814fbce65d87632020319f',
  '0040_live2d_edit_run_results': '5a28667a0b58d3783d7902cebcae67dc3cb8b63b1870e8269d975b5098787c70',
  '0041_remove_agent_child_results': '52a54ebc0de00c1dbe7176802796f01148f87171c59aa7e9a1d3117e16473ea1',
  '0042_purge_legacy_agent_events': 'd489b1fe14a3b00b84d61283efbf60bd946c1ae2b16a6c39922229ad2262d5f6',
  '0043_agent_tool_settings': '5025718240f97fc49eebd5ce73413598cd72b4975f34fad7f7e5d7e8d7b18cf9',
  '0044_user_tasks': '651bfa9d9ff02d12efb773fc89bc7f50ea952cc4d089cfee7baad87535714f20',
  '0045_pet_memory_revisions': 'ddeb621d1e987d2dd9f6a86daa40178568adfda805464d757629d7c31d4aab67',
  '0046_web': '81d4c022f4dc515f1f7429d2450872eac5939a06996c6e52b5dd9e650d00b266',
  '0047_external_task_hooks': '891f10ad628a4a727ced43588868bdb1f40ce1923d47c03107f2314dbba83279',
  '0048_live2d_facial_expressions': '57bf823199239fcc46ec6b3f42f252cf69ab0cde89b2f58fb7998ee278a4e90b',
  '0049_provider_connection_preset': 'cddfdf0581329715848e6d14ea6e1bc537d2ade1aef2216ebddfc7525aa0f6c1',
  '0050_generation_request_legacy_hash': 'b207414b0fd61c3503253d27a89802b14b9ce30d13ad1aa700e1077b0fc59dfa',
  '0051_agent_approval_review': 'dcba4498be91a996ccf4c0fc090fe91601be25f939743bb743ce6c435307b3a2',
  '0052_single_live2d_project': 'e632656151df21962d5718fd6acbf9329fe0baf73a0dca9cbabfff1723db1d46'
}

const migrationsDir = fileURLToPath(new URL('../../../../migrations', import.meta.url))

describe('migration files', () => {
  it('keeps applied migrations byte-identical', () => {
    const files = readdirSync(migrationsDir)
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
      .sort()
    expect(Object.keys(checksumByVersion).sort()).toEqual(files.map((name) => name.slice(0, -4)))
    for (const name of files) {
      const checksum = createHash('sha256')
        .update(readFileSync(join(migrationsDir, name)))
        .digest('hex')
      expect(checksum, `${name} 改写了已应用迁移的内容`).toBe(checksumByVersion[name.slice(0, -4)])
    }
  })
})
