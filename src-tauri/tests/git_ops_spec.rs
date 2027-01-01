mod support;

use matchbox_ide_lib::fs_ops::get_git_status;
use matchbox_ide_lib::git_ops::{
    git_changed_files, git_checkpoint_diff, git_commit, git_create_checkpoints, git_discard_file,
    git_file_diff, git_file_gutter_with_cache, git_line_blame, git_restore_checkpoints,
    git_show_commit_diff, git_stage_all, git_stage_file, git_unstage_file, GitGutterCacheState,
};
use support::TempGitRepo;

mod describe_git_status_and_changed_files {
    use super::*;

    #[tokio::test]
    async fn it_reports_modified_untracked_utf8_spaces_and_monorepo_subfolder_files() {
        let repo = TempGitRepo::new();
        repo.commit_file("packages/web/src/app.ts", "const a = 1;\n", "init");
        repo.commit_file("packages/api/server.rs", "fn main() {}\n", "api init");

        // Modify tracked file + add UTF-8 Vietnamese filename with spaces + untracked in another package
        repo.write("packages/web/src/app.ts", "const a = 2;\n");
        repo.write("packages/web/src/ghi chú tiếng việt.ts", "export const x = 1;\n");
        repo.write("packages/api/new_endpoint.rs", "pub fn ping() {}\n");

        // Root-level scan sees all 3
        let root_files = git_changed_files(repo.root_str()).await.unwrap();
        let root_paths: Vec<&str> = root_files.iter().map(|f| f.path.as_str()).collect();
        assert!(root_paths.contains(&"packages/web/src/app.ts"));
        assert!(
            root_paths.contains(&"packages/web/src/ghi chú tiếng việt.ts"),
            "UTF-8 filename with spaces should not be octal-escaped: {:?}",
            root_paths
        );
        assert!(root_paths.contains(&"packages/api/new_endpoint.rs"));

        // Monorepo subfolder scan sees ONLY packages/web files
        let web_root = repo.path_str("packages/web");
        let web_files = git_changed_files(web_root.clone()).await.unwrap();
        let web_paths: Vec<&str> = web_files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(web_paths.len(), 2, "got: {:?}", web_paths);
        assert!(web_paths.iter().any(|p| p.ends_with("src/app.ts")));
        assert!(web_paths.iter().any(|p| p.ends_with("src/ghi chú tiếng việt.ts")));

        // get_git_status parity with -uall in subfolder
        let summary = get_git_status(web_root).await.unwrap();
        assert_eq!(summary.branch, "main");
        assert_eq!(summary.changed_count, 2);
    }

    #[tokio::test]
    async fn it_stages_unstages_discards_and_commits_cleanly() {
        let repo = TempGitRepo::new();
        repo.commit_file("hello.txt", "line1\n", "initial");

        // Modify + stage + unstage + discard
        repo.write("hello.txt", "line1\nline2\n");
        git_stage_file(repo.root_str(), "hello.txt".into()).await.unwrap();
        let staged = git_changed_files(repo.root_str()).await.unwrap();
        assert!(staged.iter().any(|f| f.path == "hello.txt" && f.staged));

        let staged_diff = git_file_diff(repo.root_str(), "hello.txt".into(), true)
            .await
            .unwrap();
        assert!(staged_diff.contains("+line2"));

        git_unstage_file(repo.root_str(), "hello.txt".into()).await.unwrap();
        let unstaged = git_changed_files(repo.root_str()).await.unwrap();
        assert!(unstaged.iter().any(|f| f.path == "hello.txt" && !f.staged));

        git_discard_file(repo.root_str(), "hello.txt".into(), false)
            .await
            .unwrap();
        assert_eq!(repo.read("hello.txt"), "line1\n");

        // Untracked file discard removes it from disk
        repo.write("temp_untracked.txt", "scratch\n");
        git_discard_file(repo.root_str(), "temp_untracked.txt".into(), true)
            .await
            .unwrap();
        assert!(!repo.exists("temp_untracked.txt"));

        // Stage all + commit
        repo.write("hello.txt", "line1\ncommitted\n");
        repo.write("extra.txt", "brand new\n");
        git_stage_all(repo.root_str()).await.unwrap();
        git_commit(repo.root_str(), "feat: add extra".into())
            .await
            .unwrap();

        let after_commit = git_changed_files(repo.root_str()).await.unwrap();
        assert!(after_commit.is_empty());
    }
}

mod describe_git_gutter_and_blame {
    use super::*;

    #[tokio::test]
    async fn it_computes_live_in_memory_gutter_and_preserves_eof_newline_metadata() {
        let repo = TempGitRepo::new();
        repo.commit_file("main.rs", "fn a() {}\nfn b() {}\nfn c() {}\n", "init");
        let cache = GitGutterCacheState::default();
        let abs = repo.path_str("main.rs");

        // Live buffer edit (unsaved on disk) detects modified + added lines immediately
        let live = "fn a() {}\nfn b_changed() {}\nfn c() {}\nfn d() {}\n".to_string();
        let hunks = git_file_gutter_with_cache(&cache, repo.root_str(), abs.clone(), Some(live))
            .await
            .unwrap();
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].kind, "modified");
        assert_eq!(hunks[0].hunk_start, 2);
        assert_eq!(hunks[0].base_has_trailing_newline, Some(true));
        assert_eq!(hunks[1].kind, "added");
        assert_eq!(hunks[1].hunk_start, 4);

        // Removing only trailing EOF newline still produces a hunk so Revert restores exact EOF
        let no_eof = "fn a() {}\nfn b() {}\nfn c() {}".to_string();
        let eof_hunks = git_file_gutter_with_cache(&cache, repo.root_str(), abs.clone(), Some(no_eof))
            .await
            .unwrap();
        assert_eq!(eof_hunks.len(), 1);
        assert_eq!(eof_hunks[0].kind, "modified");
        assert_eq!(eof_hunks[0].base_has_trailing_newline, Some(true));

        // After committing a new change, cache invalidates via commit OID stamp
        repo.commit_file("main.rs", "fn a() {}\nfn b() {}\nfn c() {}\nfn d() {}\n", "add d");
        let clean_hunks = git_file_gutter_with_cache(
            &cache,
            repo.root_str(),
            abs,
            Some("fn a() {}\nfn b() {}\nfn c() {}\nfn d() {}\n".to_string()),
        )
        .await
        .unwrap();
        assert!(clean_hunks.is_empty());
    }

    #[tokio::test]
    async fn it_returns_line_blame_and_commit_diff() {
        let repo = TempGitRepo::new();
        let sha = repo.commit_file("lib.rs", "let x = 1;\nlet y = 2;\n", "chore: seed lib");

        let blame = git_line_blame(repo.root_str(), repo.path_str("lib.rs"), 2)
            .await
            .unwrap()
            .expect("committed line should have blame info");
        assert_eq!(blame.author, "MatchBox Test");
        assert_eq!(blame.summary, "chore: seed lib");
        assert!(sha.starts_with(&blame.hash));

        let commit_diff = git_show_commit_diff(repo.root_str(), blame.full_hash, None)
            .await
            .unwrap();
        assert!(commit_diff.contains("chore: seed lib"));
        assert!(commit_diff.contains("+let y = 2;"));
    }
}

mod describe_git_checkpoints_and_selective_rollback {
    use super::*;

    #[tokio::test]
    async fn it_captures_checkpoint_diffs_and_supports_selective_rollback() {
        let repo = TempGitRepo::new();
        repo.commit_file("file_a.ts", "export const a = 1;\n", "init a");
        repo.commit_file("file_b.ts", "export const b = 1;\n", "init b");

        let cps = git_create_checkpoints(vec![repo.root_str()])
            .await
            .unwrap();
        assert_eq!(cps.len(), 1);

        // Simulate agent editing file_a.ts, file_b.ts, and creating untracked file_c.ts
        repo.write("file_a.ts", "export const a = 999;\n");
        repo.write("file_b.ts", "export const b = 999;\n");
        repo.write("file_c.ts", "export const c = 3;\n");

        let preview = git_checkpoint_diff(cps.clone()).await.unwrap();
        let preview_paths: Vec<&str> = preview.iter().map(|f| f.rel_path.as_str()).collect();
        assert!(preview_paths.contains(&"file_a.ts"));
        assert!(preview_paths.contains(&"file_b.ts"));
        assert!(preview_paths.contains(&"file_c.ts"));

        // Selective rollback: restore ONLY file_a.ts and delete untracked file_c.ts; keep file_b.ts!
        let only = vec![repo.path_str("file_a.ts"), repo.path_str("file_c.ts")];
        let res = git_restore_checkpoints(cps.clone(), Some(only))
            .await
            .unwrap();
        assert_eq!(res.restored_count, 1);
        assert_eq!(res.deleted_count, 1);
        assert_eq!(repo.read("file_a.ts"), "export const a = 1;\n");
        assert_eq!(repo.read("file_b.ts"), "export const b = 999;\n");
        assert!(!repo.exists("file_c.ts"));

        // Full rollback now restores remaining file_b.ts
        let res2 = git_restore_checkpoints(cps, None).await.unwrap();
        assert_eq!(res2.restored_count, 1);
        assert_eq!(repo.read("file_b.ts"), "export const b = 1;\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn it_restores_selective_checkpoint_paths_through_symlinked_workspace() {
        let repo = TempGitRepo::new();
        repo.commit_file("file_a.ts", "export const a = 1;\n", "init a");
        repo.commit_file("file_b.ts", "export const b = 1;\n", "init b");

        let link_ws = support::TempWorkspace::new();
        let symlink_path = link_ws.path("linked-repo");
        std::os::unix::fs::symlink(repo.root(), &symlink_path).expect("symlink failed");

        let cps = git_create_checkpoints(vec![repo.root_str()])
            .await
            .unwrap();
        repo.write("file_a.ts", "export const a = 999;\n");
        repo.write("file_b.ts", "export const b = 999;\n");

        let symlink_file_a = symlink_path.join("file_a.ts").to_string_lossy().to_string();
        let res = git_restore_checkpoints(cps, Some(vec![symlink_file_a]))
            .await
            .unwrap();
        assert_eq!(res.restored_count, 1);
        assert_eq!(repo.read("file_a.ts"), "export const a = 1;\n");
        assert_eq!(repo.read("file_b.ts"), "export const b = 999;\n");
    }

    #[tokio::test]
    async fn it_checkpoints_and_restores_across_multiple_open_repos_and_staged_new_files() {
        let repo_web = TempGitRepo::new();
        repo_web.commit_file("app.ts", "export const web = 1;\n", "init web");
        let repo_bi = TempGitRepo::new();
        repo_bi.commit_file("report.rb", "class Report; end\n", "init bi");

        let cps = git_create_checkpoints(vec![repo_web.root_str(), repo_bi.root_str()])
            .await
            .unwrap();
        assert_eq!(cps.len(), 2);

        // Agent edits sibling repo and stages a brand-new file
        repo_bi.write("report.rb", "class Report; def broken; end; end\n");
        repo_bi.write("extra_new.rb", "puts 'hi'\n");
        repo_bi.git(&["add", "extra_new.rb"]);

        let preview = git_checkpoint_diff(cps.clone()).await.unwrap();
        assert_eq!(preview.len(), 2);

        let res = git_restore_checkpoints(cps, None).await.unwrap();
        assert_eq!(res.restored_count, 1);
        assert_eq!(res.deleted_count, 1);
        assert_eq!(repo_bi.read("report.rb"), "class Report; end\n");
        assert!(!repo_bi.exists("extra_new.rb"));
        // Real git index must not retain phantom staged entry for deleted extra_new.rb
        let status = repo_bi.git(&["status", "--porcelain"]);
        assert!(status.trim().is_empty(), "expected clean git status, got: {}", status);
    }
}
