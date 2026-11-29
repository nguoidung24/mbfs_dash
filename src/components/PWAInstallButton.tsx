import React, { useState } from 'react';
import { Download, Share, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  compactOnMobile?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  compactOnMobile = false,
}) => {
  const { isInstallable, isInstalled, isIOS, isInIframe, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        title="Cài đặt ứng dụng lên thiết bị"
        className="inline-flex items-center justify-center gap-1.5 min-h-[38px] sm:min-h-0 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span className={compactOnMobile ? 'hidden md:inline' : ''}>Cài ứng dụng</span>
      </button>
    );
  }

  if (isIOS || isInIframe) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowGuide(true)}
          title="Hướng dẫn cài đặt ứng dụng"
          className="inline-flex items-center justify-center gap-1.5 min-h-[38px] sm:min-h-0 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Smartphone className="w-3.5 h-3.5 shrink-0 text-blue-700" />
          <span className={compactOnMobile ? 'hidden md:inline' : ''}>Cài đặt PWA</span>
        </button>

        {showGuide && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-4">
            <div className="w-full max-w-md bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl p-5 space-y-4 pb-safe shadow-xl">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">
                    Cài đặt ứng dụng lên thiết bị
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Cài lên điện thoại hoặc laptop để mở nhanh và nhận thông báo
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                  aria-label="Đóng"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {isIOS ? (
                <ol className="space-y-2.5 text-xs text-slate-700 leading-relaxed">
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">1.</span>
                    <span>
                      Mở liên kết ứng dụng trực tiếp bằng trình duyệt <strong>Safari</strong> (không mở trong khung xem trước).
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">2.</span>
                    <span>
                      Chạm vào nút{' '}
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 font-medium text-slate-900">
                        <Share className="w-3 h-3" /> Chia sẻ
                      </span>{' '}
                      trên thanh công cụ Safari.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">3.</span>
                    <span>
                      Chọn <strong>Thêm vào Màn hình chính (Add to Home Screen)</strong> rồi bấm <strong>Thêm</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">4.</span>
                    <span>
                      Mở ứng dụng từ màn hình chính và bấm biểu tượng chuông để bật thông báo.
                    </span>
                  </li>
                </ol>
              ) : (
                <ol className="space-y-2.5 text-xs text-slate-700 leading-relaxed">
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">1.</span>
                    <span>
                      Mở ứng dụng ở một tab trình duyệt độc lập (sử dụng <strong>Shared App URL</strong>, không nằm trong khung xem trước).
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">2.</span>
                    <span>
                      Nhấn nút <strong>Cài ứng dụng</strong> trên thanh tiêu đề hoặc biểu tượng cài đặt trên thanh địa chỉ Chrome / Edge.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="font-semibold text-blue-700 shrink-0">3.</span>
                    <span>
                      Nhấn biểu tượng chuông ở góc trên bên phải để cho phép ứng dụng gửi thông báo.
                    </span>
                  </li>
                </ol>
              )}

              <div className="flex justify-end pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                >
                  Đã hiểu
                </button>
              </div>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
