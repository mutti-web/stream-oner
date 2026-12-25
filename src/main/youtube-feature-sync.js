'use strict';

/**
 * 表示フラグの反映。チャット取得の開始は起動時自動開始と明示操作だけが行う。
 * 表示 OFF のときだけポーラーを止め、ON のときは取得状態を変えない。
 */
function syncYoutubePollerWithDisplayFlag(featureEnabled, ytManager) {
  if (!featureEnabled) {
    ytManager?.stopPoller();
  }
}

module.exports = { syncYoutubePollerWithDisplayFlag };
