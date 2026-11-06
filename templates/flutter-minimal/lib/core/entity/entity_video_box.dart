import "package:flutter/material.dart";
import "package:video_player/video_player.dart";

/// 详情页顶部的播放器。只有声明了视频字段的 App 才带这个文件和 video_player 依赖。
class EntityVideoBox extends StatefulWidget {
  const EntityVideoBox({super.key, required this.url});

  final String url;

  @override
  State<EntityVideoBox> createState() => _EntityVideoBoxState();
}

class _EntityVideoBoxState extends State<EntityVideoBox> {
  VideoPlayerController? _controller;
  bool _loading = false;
  String? _error;

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  Future<void> _start() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final controller = VideoPlayerController.networkUrl(Uri.parse(widget.url));
    try {
      await controller.initialize();
      await controller.play();
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() {
        _controller = controller;
        _loading = false;
      });
    } catch (error) {
      await controller.dispose();
      if (!mounted) return;
      setState(() {
        _error = "视频加载失败";
        _loading = false;
      });
    }
  }

  void _toggle() {
    final controller = _controller;
    if (controller == null) return;
    setState(() {
      controller.value.isPlaying ? controller.pause() : controller.play();
    });
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (controller != null) {
      return GestureDetector(
        onTap: _toggle,
        child: AspectRatio(
          aspectRatio: controller.value.aspectRatio,
          child: VideoPlayer(controller),
        ),
      );
    }
    final colors = Theme.of(context).colorScheme;
    final error = _error;
    return Container(
      height: 220,
      color: colors.surfaceContainerHighest,
      alignment: Alignment.center,
      child: _loading
          ? const CircularProgressIndicator()
          : Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconButton.filled(
                  onPressed: _start,
                  tooltip: "播放",
                  iconSize: 36,
                  icon: const Icon(Icons.play_arrow),
                ),
                if (error != null) Text(error, style: TextStyle(color: colors.error)),
              ],
            ),
    );
  }
}
