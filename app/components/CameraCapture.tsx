"use client";

import { useEffect, useRef, useState } from "react";

// Camera-only proof capture for the web portal: opens the device camera with
// getUserMedia and grabs a frame. There is deliberately NO file <input> and no
// gallery option, so the photo must be taken live (used for payout-release
// proof). The frame is scaled to 1600px and saved as JPEG, matching the other
// proof uploads in the app.
export function CameraCapture({
  onCapture,
  onClear,
  captured,
}: {
  onCapture: (blob: Blob) => void;
  onClear: () => void;
  captured: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    function stop() {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    async function start() {
      setError(null);
      setStarting(true);
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This device or browser has no camera support.");
        setStarting(false);
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
      } catch {
        setError(
          "Could not open the camera. Allow camera access in your browser and make sure a camera is connected, then try again.",
        );
      } finally {
        if (!cancelled) setStarting(false);
      }
    }

    if (captured) stop();
    else void start();

    return () => {
      cancelled = true;
      stop();
    };
  }, [captured]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  function take() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        setPreviewUrl(URL.createObjectURL(blob));
        onCapture(blob);
      },
      "image/jpeg",
      0.82,
    );
  }

  function retake() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    onClear();
  }

  const frame: React.CSSProperties = {
    width: "100%",
    maxWidth: 360,
    aspectRatio: "4 / 3",
    objectFit: "cover",
    borderRadius: 12,
    background: "#000",
    display: "block",
  };
  const btn: React.CSSProperties = {
    marginTop: 8,
    padding: "10px 16px",
    borderRadius: 10,
    border: "1px solid var(--pkc-border, #2a3a4d)",
    background: "var(--pkc-accent, #0ea5e9)",
    color: "#fff",
    fontWeight: 700,
    cursor: "pointer",
  };

  if (captured && previewUrl) {
    return (
      <div>
        <img src={previewUrl} alt="Payout proof photo" style={frame} />
        <button type="button" style={{ ...btn, background: "transparent", color: "inherit" }} onClick={retake}>
          ↺ Retake photo
        </button>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ color: "#f87171", fontSize: 14, lineHeight: 1.4 }}>
        {error}
      </div>
    );
  }

  return (
    <div>
      <video ref={videoRef} playsInline muted style={frame} />
      <button type="button" style={btn} onClick={take} disabled={starting}>
        {starting ? "Starting camera…" : "📷 Take photo"}
      </button>
    </div>
  );
}
