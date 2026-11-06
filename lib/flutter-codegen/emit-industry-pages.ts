import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import { pascalCase } from "./dart-emit";

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}

/** 使用 industry-game 模板（Flame SimpleGame） */
export function emitFlutterIndustryGamePage(
  screen: AppSpecScreen,
  _spec: AppSpec
): string {
  const className = `${pascalCase(screen.id)}GamePage`;
  const title = esc(screen.title);
  return `import "package:flutter/material.dart";
import "package:flame/game.dart";

import "../../core/data/app_repository.dart";
import "../../core/entity/entity_schema.dart";
import "../../features/game/services/game_service.dart";

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) {
    final game = SimpleGame();
    return Scaffold(
      appBar: AppBar(title: const Text("${title}")),
      body: GameWidget(
        game: game,
        overlayBuilderMap: {
          "GameOver": (ctx, g) {
            final simple = g as SimpleGame;
            return Center(
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                    const Text("游戏结束", style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold)),
                    const SizedBox(height: 16),
                    OutlinedButton(
                      onPressed: () async {
                        final messenger = ScaffoldMessenger.of(ctx);
                        final scores = EntityRegistry.byTable("game_scores");
                        if (scores == null) return;
                        await AppRepository.insert(scores, {
                          "score": simple.score,
                          "played_at": DateTime.now().toIso8601String(),
                        });
                        messenger.showSnackBar(const SnackBar(content: Text("成绩已保存")));
                      },
                      child: const Text("保存成绩"),
                    ),
                    const SizedBox(height: 8),
                    ElevatedButton(
                      onPressed: simple.restart,
                      child: const Text("再来一局"),
                    ),
                  ]),
                ),
              ),
            );
          },
        },
      ),
    );
  }
}
`;
}
