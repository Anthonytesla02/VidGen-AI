import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { GoogleGenAI, Modality } from '@google/genai';
import { Play, Pause, Download, Settings, RefreshCw, Video, Image as ImageIcon, Music, CheckCircle2, Loader2, AlertCircle, Smartphone, Monitor, Captions } from 'lucide-react';

// --- Types ---

type VisualType = 'video' | 'image';
type SourceType = 'pexels' | 'ai_generated';
type AspectRatio = 'landscape' | 'portrait';

interface ScriptData {
  title: string;
  script: string;
  sentences: string[];
}

interface ShotPlan {
  sentence: string;
  shot_type: string;
  action: string;
  keywords: string[];
  prefer_video: boolean;
}

interface Asset {
  sentence_index: number;
  visual_type: VisualType;
  source: SourceType;
  file_url: string;
  description: string;
}

interface Timing {
  sentence_index: number;
  duration: number; // in seconds
  start_time: number;
  end_time: number;
}

interface VideoState {
  script: ScriptData | null;
  shotlist: ShotPlan[] | null;
  assets: Asset[] | null;
  audioUrl: string | null;
  timings: Timing[] | null;
  aspectRatio: AspectRatio; // Store this in state so player knows how to render
}

// --- Utilities ---

const writeWavHeader = (samples: Uint8Array, sampleRate: number, numChannels: number, bitDepth: number) => {
  const buffer = new ArrayBuffer(44 + samples.length);
  const view = new DataView(buffer);

  const writeString = (view: DataView, offset: number, string: string) => {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  };

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + samples.length, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitDepth / 8), true);
  view.setUint16(32, numChannels * (bitDepth / 8), true);
  view.setUint16(34, bitDepth, true);
  writeString(view, 36, 'data');
  view.setUint32(40, samples.length, true);

  const dataView = new Uint8Array(buffer, 44);
  dataView.set(samples);

  return buffer;
};

// --- Components ---

const App = () => {
  // State
  const [apiKey] = useState(process.env.API_KEY || '');
  const [pexelsKey, setPexelsKey] = useState(localStorage.getItem('PEXELS_KEY') || '');
  
  // Generation Inputs
  const [prompt, setPrompt] = useState('The history of coffee');
  const [duration, setDuration] = useState(1); // Minutes
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('landscape');

  const [status, setStatus] = useState<'IDLE' | 'SCRIPTING' | 'PLANNING' | 'SOURCING' | 'NARRATING' | 'READY' | 'ERROR'>('IDLE');
  const [progressLog, setProgressLog] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');
  const [videoState, setVideoState] = useState<VideoState>({ script: null, shotlist: null, assets: null, audioUrl: null, timings: null, aspectRatio: 'landscape' });
  const [showSettings, setShowSettings] = useState(false);

  // Refs for logic
  const abortControllerRef = useRef<AbortController | null>(null);

  // Helper to log progress
  const log = (msg: string) => setProgressLog(prev => [...prev, msg]);

  // --- Pipeline Steps ---

  const handleGenerate = async () => {
    if (!apiKey) {
      setErrorMsg("Gemini API Key is missing (process.env.API_KEY).");
      return;
    }
    
    setStatus('SCRIPTING');
    setProgressLog(['Starting generation pipeline...']);
    setErrorMsg('');
    setVideoState({ script: null, shotlist: null, assets: null, audioUrl: null, timings: null, aspectRatio });

    abortControllerRef.current = new AbortController();
    const ai = new GoogleGenAI({ apiKey });

    try {
      // 1. Script Generation
      log(`Writing script (~${duration} min)...`);
      
      // Calculate target word count (approx 150 wpm)
      const targetWordCount = duration * 150;
      
      const scriptPrompt = `
        You are a YouTube video scriptwriter. 
        Topic: "${prompt}"
        Target Duration: ${duration} minutes.
        Target Word Count: Approximately ${targetWordCount} words.
        
        Rules:
        - Conversational, natural, friendly tone.
        - "Show, don't tell".
        - No lists, headings, or slide formatting.
        - Include a short hook and a natural CTA.
        - Split script into clear, short/medium sentences.
        - CRITICAL: Ensure the script is long enough to meet the ${duration} minute target.
        
        Output JSON: { "title": string, "script": string, "sentences": string[] }
      `;

      const scriptResp = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: scriptPrompt,
        config: { 
            responseMimeType: 'application/json',
            // Increase output tokens for longer scripts
            maxOutputTokens: 8192 
        }
      });
      
      const scriptData: ScriptData = JSON.parse(scriptResp.text || '{}');
      if (!scriptData.script || !scriptData.sentences) throw new Error("Invalid script response");
      
      setVideoState(prev => ({ ...prev, script: scriptData }));
      log(`Script generated: "${scriptData.title}" (${scriptData.sentences.length} sentences)`);

      // 2. Shot Planning
      setStatus('PLANNING');
      log('Planning shots and visuals...');
      
      // We chunk the shot planning if it's too long, but for now let's try single pass with high context
      const shotListPrompt = `
        Create a visual shotlist for these sentences. 
        Context: Video Aspect Ratio is ${aspectRatio}.

        Sentences:
        ${JSON.stringify(scriptData.sentences)}

        For each sentence, return a JSON object in a list:
        {
          "sentence": "Original sentence",
          "shot_type": "wide/closeup/cinematic/drone",
          "action": "Visual description suitable for stock footage search",
          "keywords": ["pexels_search_term_1", "term_2"],
          "prefer_video": true
        }
      `;

      const shotResp = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: shotListPrompt,
        config: { responseMimeType: 'application/json', maxOutputTokens: 8192 }
      });

      const shotlist: ShotPlan[] = JSON.parse(shotResp.text || '[]');
      setVideoState(prev => ({ ...prev, shotlist }));
      log(`Shotlist planned: ${shotlist.length} scenes.`);

      // 3. Asset Sourcing
      setStatus('SOURCING');
      log(`Sourcing assets (${aspectRatio})...`);
      const assets: Asset[] = [];

      for (let i = 0; i < shotlist.length; i++) {
        const shot = shotlist[i];
        let assetFound = false;
        let asset: Asset | null = null;
        
        const orientationParam = aspectRatio === 'landscape' ? 'landscape' : 'portrait';

        // Try Pexels Video
        if (pexelsKey && shot.prefer_video) {
           try {
             const query = shot.keywords[0] || 'abstract';
             // log(`[Pexels] Searching video for: ${query}`);
             const vidRes = await fetch(`https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=1&orientation=${orientationParam}&size=medium`, {
               headers: { Authorization: pexelsKey }
             });
             const vidData = await vidRes.json();
             if (vidData.videos && vidData.videos.length > 0) {
               // Find best quality fit
               const videoFile = vidData.videos[0].video_files.find((f: any) => 
                 aspectRatio === 'landscape' ? (f.width >= 1280) : (f.height >= 960)
               ) || vidData.videos[0].video_files[0];

               if (videoFile && videoFile.link) {
                   asset = {
                     sentence_index: i,
                     visual_type: 'video',
                     source: 'pexels',
                     file_url: videoFile.link,
                     description: shot.action
                   };
                   assetFound = true;
               }
             }
           } catch (e) {
             console.warn("Pexels video fetch failed", e);
           }
        }

        // Try Pexels Image if no video or video failed
        if (!assetFound && pexelsKey) {
            try {
              const query = shot.keywords[0] || 'background';
              // log(`[Pexels] Searching image for: ${query}`);
              const imgRes = await fetch(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=1&orientation=${orientationParam}`, {
                headers: { Authorization: pexelsKey }
              });
              const imgData = await imgRes.json();
              if (imgData.photos && imgData.photos.length > 0) {
                asset = {
                  sentence_index: i,
                  visual_type: 'image',
                  source: 'pexels',
                  file_url: imgData.photos[0].src.large2x,
                  description: shot.action
                };
                assetFound = true;
              }
            } catch (e) {
               console.warn("Pexels image fetch failed", e);
            }
        }

        // Fallback to Gemini Image Generation
        if (!assetFound) {
            // log(`[Gemini] Generating AI image for scene ${i + 1}...`);
            try {
                const imgGenResp = await ai.models.generateContent({
                    model: 'gemini-2.5-flash-image',
                    contents: {
                        parts: [{ text: `Cinematic, photorealistic, high quality image, ${aspectRatio} aspect ratio: ${shot.action}. No text.` }]
                    },
                    config: {
                        imageConfig: {
                            aspectRatio: aspectRatio === 'landscape' ? "16:9" : "9:16"
                        }
                    }
                });
                
                // Extract image from parts
                let base64Img = null;
                if (imgGenResp.candidates?.[0]?.content?.parts) {
                   for (const part of imgGenResp.candidates[0].content.parts) {
                       if (part.inlineData) {
                           base64Img = part.inlineData.data;
                           break;
                       }
                   }
                }

                if (base64Img) {
                    asset = {
                        sentence_index: i,
                        visual_type: 'image',
                        source: 'ai_generated',
                        file_url: `data:image/jpeg;base64,${base64Img}`,
                        description: shot.action
                    };
                    assetFound = true;
                }
            } catch (e) {
                console.error("AI Image Gen failed", e);
            }
        }

        // Ultimate fallback (Placeholder)
        if (!assetFound) {
            const dims = aspectRatio === 'landscape' ? '1920x1080' : '1080x1920';
            asset = {
                sentence_index: i,
                visual_type: 'image',
                source: 'ai_generated',
                file_url: `https://placehold.co/${dims}/1a1a1a/FFF?text=Scene+${i+1}`,
                description: 'Placeholder'
            };
        }
        
        if (asset) assets.push(asset);
        // Throttle slightly to avoid rate limits if loop is tight
        if (i % 5 === 0) await new Promise(r => setTimeout(r, 100));
      }
      
      setVideoState(prev => ({ ...prev, assets }));
      
      // 4. Audio Generation
      setStatus('NARRATING');
      log('Generating voiceover...');

      const ttsResp = await ai.models.generateContent({
          model: 'gemini-2.5-flash-preview-tts',
          contents: { parts: [{ text: scriptData.script }] },
          config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } }
              }
          }
      });

      const audioBase64 = ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!audioBase64) throw new Error("TTS generation failed (No audio data).");
      
      // Decode Base64 to Raw PCM
      const audioBytes = atob(audioBase64);
      const audioArray = new Uint8Array(audioBytes.length);
      for(let i=0; i<audioBytes.length; i++) audioArray[i] = audioBytes.charCodeAt(i);
      
      const wavBuffer = writeWavHeader(audioArray, 24000, 1, 16);
      const audioBlob = new Blob([wavBuffer], { type: 'audio/wav' });
      const audioUrl = URL.createObjectURL(audioBlob);

      setVideoState(prev => ({ ...prev, audioUrl }));

      // 5. Calculate Timings
      log('Synchronizing timeline...');
      const timings: Timing[] = [];
      let currentTime = 0;
      
      // Simple heuristic alignment. 
      // A better way would be using the timestamp data from TTS if available, but for now simple allocation:
      // Total Audio Duration / Total Words * Sentence Words
      
      // We need audio duration first.
      const tempAudio = new Audio(audioUrl);
      await new Promise(r => { tempAudio.onloadedmetadata = r; tempAudio.onerror = r; });
      const totalAudioDuration = tempAudio.duration || (scriptData.script.split(' ').length / 2.5);

      const totalWords = scriptData.script.split(' ').length;
      
      for (let i = 0; i < scriptData.sentences.length; i++) {
        const sentence = scriptData.sentences[i];
        const wordCount = sentence.split(' ').length;
        // Distribute time proportionally based on word count
        const duration = (wordCount / totalWords) * totalAudioDuration;
        
        timings.push({
            sentence_index: i,
            duration: duration,
            start_time: currentTime,
            end_time: currentTime + duration
        });
        currentTime += duration;
      }
      setVideoState(prev => ({ ...prev, timings }));

      setStatus('READY');
      log('Video generation complete!');

    } catch (err: any) {
      console.error(err);
      setErrorMsg(err.message || "An unexpected error occurred.");
      setStatus('ERROR');
    }
  };

  const handleSavePexels = (key: string) => {
    setPexelsKey(key);
    localStorage.setItem('PEXELS_KEY', key);
    setShowSettings(false);
  };

  return (
    <div className="min-h-screen text-gray-200 p-6 flex flex-col items-center">
      <header className="w-full max-w-6xl flex justify-between items-center mb-8">
        <div className="flex items-center gap-2">
            <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center">
                <Video className="w-5 h-5 text-white" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight">Gemini Video Orchestrator</h1>
        </div>
        <button onClick={() => setShowSettings(true)} className="p-2 hover:bg-gray-800 rounded-full transition">
            <Settings className="w-5 h-5 text-gray-400" />
        </button>
      </header>

      {/* Settings Modal */}
      {showSettings && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50">
            <div className="bg-gray-900 border border-gray-800 p-6 rounded-xl w-full max-w-md">
                <h2 className="text-xl font-bold mb-4">Settings</h2>
                <div className="mb-4">
                    <label className="block text-sm text-gray-400 mb-1">Pexels API Key (Optional)</label>
                    <input 
                        type="text" 
                        value={pexelsKey} 
                        onChange={(e) => setPexelsKey(e.target.value)}
                        placeholder="Paste your Pexels API Key"
                        className="w-full bg-black/50 border border-gray-700 rounded p-2 text-sm focus:border-blue-500 outline-none"
                    />
                    <p className="text-xs text-gray-500 mt-1">Required for stock video. If empty, AI images will be used.</p>
                </div>
                <div className="flex justify-end gap-2">
                    <button onClick={() => setShowSettings(false)} className="px-4 py-2 text-sm hover:text-white text-gray-400">Cancel</button>
                    <button onClick={() => handleSavePexels(pexelsKey)} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded text-sm font-medium text-white">Save</button>
                </div>
            </div>
        </div>
      )}

      {/* Main Input Area */}
      <div className="w-full max-w-3xl mb-8 flex flex-col gap-4">
        {/* Controls Row */}
        <div className="flex flex-wrap gap-4 items-center justify-between">
           <div className="flex items-center gap-2 bg-[#18181b] p-1 rounded-lg border border-gray-700">
               <button 
                  onClick={() => setAspectRatio('landscape')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-sm transition ${aspectRatio === 'landscape' ? 'bg-gray-700 text-white shadow' : 'text-gray-400 hover:text-white'}`}
               >
                   <Monitor className="w-4 h-4" /> Landscape
               </button>
               <button 
                  onClick={() => setAspectRatio('portrait')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-sm transition ${aspectRatio === 'portrait' ? 'bg-gray-700 text-white shadow' : 'text-gray-400 hover:text-white'}`}
               >
                   <Smartphone className="w-4 h-4" /> Portrait
               </button>
           </div>
           
           <div className="flex items-center gap-2">
               <span className="text-sm text-gray-400">Duration:</span>
               <select 
                  value={duration} 
                  onChange={(e) => setDuration(Number(e.target.value))}
                  className="bg-[#18181b] border border-gray-700 rounded-md px-3 py-1.5 text-sm outline-none focus:border-blue-500"
               >
                   <option value={1}>1 min (Short)</option>
                   <option value={3}>3 min (Medium)</option>
                   <option value={5}>5 min (Long)</option>
                   <option value={10}>10 min (Epic)</option>
               </select>
           </div>
        </div>

        <div className="relative">
            <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                disabled={status !== 'IDLE' && status !== 'READY' && status !== 'ERROR'}
                className="w-full bg-[#18181b] border border-gray-700 rounded-xl p-4 pr-12 text-lg focus:ring-2 focus:ring-blue-500/50 outline-none resize-none h-32"
                placeholder="Describe your video topic..."
            />
            <div className="absolute bottom-4 right-4 flex gap-2">
                <button 
                    onClick={handleGenerate}
                    disabled={status !== 'IDLE' && status !== 'READY' && status !== 'ERROR'}
                    className={`flex items-center gap-2 px-6 py-2 rounded-lg font-medium transition-all ${
                        status === 'IDLE' || status === 'READY' || status === 'ERROR'
                        ? 'bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-900/20' 
                        : 'bg-gray-700 text-gray-400 cursor-not-allowed'
                    }`}
                >
                   {status !== 'IDLE' && status !== 'READY' && status !== 'ERROR' ? <Loader2 className="w-4 h-4 animate-spin"/> : <RefreshCw className="w-4 h-4" />}
                   Generate Video
                </button>
            </div>
        </div>
        
        {/* Progress Log */}
        {(status !== 'IDLE' || errorMsg) && (
             <div className="mt-2 p-4 bg-black/30 rounded-lg border border-gray-800 font-mono text-sm max-h-40 overflow-y-auto">
                {progressLog.map((line, i) => (
                    <div key={i} className="text-gray-400 mb-1 last:text-blue-400">> {line}</div>
                ))}
                {errorMsg && <div className="text-red-400 mt-2 flex items-center gap-2"><AlertCircle className="w-4 h-4"/> {errorMsg}</div>}
             </div>
        )}
      </div>

      {/* Editor / Player View */}
      {status === 'READY' && videoState.script && (
        <div className={`w-full ${aspectRatio === 'landscape' ? 'max-w-6xl' : 'max-w-2xl'} animate-fade-in`}>
           <VideoPlayer state={videoState} />
        </div>
      )}
    </div>
  );
};

// --- Player Component ---

const VideoPlayer = ({ state }: { state: VideoState }) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const audioRef = useRef<HTMLAudioElement>(null);
    const requestRef = useRef<number>();
    
    // Playback state
    const [isPlaying, setIsPlaying] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [showCaptions, setShowCaptions] = useState(true);
    
    // Time tracking
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    
    // Export refs
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const exportStartTimeRef = useRef<number>(0);
    const exportAudioCtxRef = useRef<AudioContext | null>(null);

    // Asset refs
    const [assetsLoaded, setAssetsLoaded] = useState(false);
    const imageElements = useRef<Map<string, HTMLImageElement>>(new Map());
    const videoElements = useRef<Map<string, HTMLVideoElement>>(new Map());

    // Initialize Assets
    useEffect(() => {
        const load = async () => {
            if (!state.assets) return;
            setAssetsLoaded(false);
            const promises = state.assets.map(asset => {
                return new Promise<void>((resolve) => {
                    if (asset.visual_type === 'image') {
                        const img = new Image();
                        img.crossOrigin = "anonymous";
                        img.src = asset.file_url;
                        img.onload = () => {
                            imageElements.current.set(asset.file_url, img);
                            resolve();
                        };
                        img.onerror = () => {
                            console.warn(`Failed to load image: ${asset.file_url}`);
                            resolve(); 
                        };
                    } else {
                        const vid = document.createElement('video');
                        vid.crossOrigin = "anonymous";
                        vid.src = asset.file_url;
                        vid.preload = 'auto';
                        vid.muted = true;
                        vid.onloadeddata = () => {
                            videoElements.current.set(asset.file_url, vid);
                            resolve();
                        };
                        vid.onerror = () => {
                            console.warn(`Failed to load video: ${asset.file_url}`);
                            resolve();
                        };
                    }
                });
            });
            await Promise.all(promises);
            setAssetsLoaded(true);
        };
        load();
    }, [state.assets]);

    // Set duration
    useEffect(() => {
        if (state.timings && state.timings.length > 0) {
            setDuration(state.timings[state.timings.length - 1].end_time);
        }
    }, [state.timings]);

    // Draw frame logic
    const drawFrame = useCallback((time: number) => {
        if (!canvasRef.current || !state.timings || !state.assets) return;
        const ctx = canvasRef.current.getContext('2d');
        if (!ctx) return;

        const width = state.aspectRatio === 'landscape' ? 1920 : 1080;
        const height = state.aspectRatio === 'landscape' ? 1080 : 1920;

        // Clear Canvas
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, width, height);

        // Find current segment
        const currentSegment = state.timings.find(t => time >= t.start_time && time < t.end_time);
        
        if (currentSegment) {
            const asset = state.assets.find(a => a.sentence_index === currentSegment.sentence_index);
            if (asset) {
                // Asset rendering logic
                const segmentProgress = (time - currentSegment.start_time) / currentSegment.duration;
                
                if (asset.visual_type === 'image') {
                    const img = imageElements.current.get(asset.file_url);
                    if (img) {
                        // Ken Burns
                        const scale = 1.0 + (segmentProgress * 0.15);
                        const drawW = width * scale;
                        const drawH = height * scale;
                        const x = (width - drawW) / 2;
                        const y = (height - drawH) / 2;
                        
                        try {
                           ctx.drawImage(img, x, y, drawW, drawH);
                        } catch(e) { /* ignore */ }
                    }
                } else {
                    const vid = videoElements.current.get(asset.file_url);
                    if (vid) {
                        const loopTime = (time - currentSegment.start_time) % (vid.duration || 1);
                        if (Math.abs(vid.currentTime - loopTime) > 0.3) {
                             vid.currentTime = loopTime;
                        }
                        if (vid.paused && !vid.ended) vid.play().catch(()=>null);
                        
                        // Cover Fit
                        const vidRatio = (vid.videoWidth || 16) / (vid.videoHeight || 9);
                        const canvasRatio = width / height;
                        let drawW, drawH, startX, startY;
                        
                        if (vidRatio > canvasRatio) {
                            drawH = height;
                            drawW = height * vidRatio;
                            startY = 0;
                            startX = (width - drawW) / 2;
                        } else {
                            drawW = width;
                            drawH = width / vidRatio;
                            startX = 0;
                            startY = (height - drawH) / 2;
                        }
                        try {
                           ctx.drawImage(vid, startX, startY, drawW, drawH);
                        } catch(e) { /* ignore */ }
                    }
                }
            }
            
            // Render Captions
            if (showCaptions && state.script) {
                const sentence = state.script.sentences[currentSegment.sentence_index];
                
                // Config text based on resolution
                const fontSize = state.aspectRatio === 'landscape' ? 48 : 64;
                const bottomMargin = state.aspectRatio === 'landscape' ? 130 : 300;
                
                ctx.font = `bold ${fontSize}px Inter, sans-serif`;
                ctx.fillStyle = 'white';
                ctx.textAlign = 'center';
                ctx.shadowColor = 'rgba(0,0,0,0.8)';
                ctx.shadowBlur = 8;
                ctx.shadowOffsetX = 2;
                ctx.shadowOffsetY = 2;
                
                const words = sentence.split(' ');
                const y = height - bottomMargin;
                
                // Wrap text logic
                const maxWidth = width * 0.9;
                if (ctx.measureText(sentence).width > maxWidth) {
                     const mid = Math.floor(words.length/2);
                     const l1 = words.slice(0,mid).join(' ');
                     const l2 = words.slice(mid).join(' ');
                     ctx.fillText(l1, width/2, y - (fontSize * 1.2));
                     ctx.fillText(l2, width/2, y);
                } else {
                    ctx.fillText(sentence, width/2, y);
                }
            }
        }
    }, [state, showCaptions]);

    // Animation Loop
    const animate = useCallback(() => {
        let t = 0;
        
        if (isExporting) {
            t = (performance.now() - exportStartTimeRef.current) / 1000;
        } else if (audioRef.current && !audioRef.current.paused) {
            t = audioRef.current.currentTime;
        } else {
            return; 
        }

        setCurrentTime(t);
        drawFrame(t);

        if (t < duration) {
            requestRef.current = requestAnimationFrame(animate);
        } else {
            setIsPlaying(false);
            if (isExporting) {
                stopRecording();
            }
        }
    }, [isExporting, duration, drawFrame]);

    // Start/Stop playback handler
    useEffect(() => {
        if (isPlaying || isExporting) {
            requestRef.current = requestAnimationFrame(animate);
        }
        return () => {
            if (requestRef.current) cancelAnimationFrame(requestRef.current);
        };
    }, [isPlaying, isExporting, animate]);


    const togglePlay = () => {
        if (!assetsLoaded) return;
        if (isExporting) return;

        if (isPlaying) {
            audioRef.current?.pause();
            setIsPlaying(false);
        } else {
            audioRef.current?.play().catch(e => console.error("Audio play failed", e));
            setIsPlaying(true);
        }
    };

    const handleReplay = () => {
        if (isExporting) return;
        if (audioRef.current) {
            audioRef.current.currentTime = 0;
            setCurrentTime(0);
        }
        if (!isPlaying) togglePlay();
    };

    const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
        if (isExporting || !audioRef.current) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const pct = Math.max(0, Math.min(1, x / rect.width));
        const newTime = pct * duration;
        
        audioRef.current.currentTime = newTime;
        setCurrentTime(newTime);
        drawFrame(newTime);
    };

    // --- EXPORT LOGIC ---
    
    const startExport = async () => {
        if (!canvasRef.current || !state.audioUrl) return;
        
        setIsExporting(true);
        setIsPlaying(false); 
        audioRef.current?.pause();
        
        const ctx = new AudioContext();
        exportAudioCtxRef.current = ctx;
        
        try {
            const response = await fetch(state.audioUrl);
            const arrayBuffer = await response.arrayBuffer();
            const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
            
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            
            const dest = ctx.createMediaStreamDestination();
            source.connect(dest);
            
            const canvasStream = canvasRef.current.captureStream(30);
            const combinedStream = new MediaStream([
                ...canvasStream.getVideoTracks(),
                ...dest.stream.getAudioTracks()
            ]);

            const recorder = new MediaRecorder(combinedStream, {
                mimeType: 'video/webm;codecs=vp9'
            });

            chunksRef.current = [];
            recorder.ondataavailable = (e) => {
                if (e.data.size > 0) chunksRef.current.push(e.data);
            };

            recorder.onstop = () => {
                const blob = new Blob(chunksRef.current, { type: 'video/webm' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${state.script?.title.replace(/[^a-z0-9]/gi, '_').toLowerCase() || 'gemini_video'}.webm`;
                a.click();
                
                setIsExporting(false);
                chunksRef.current = [];
                if (exportAudioCtxRef.current) {
                    exportAudioCtxRef.current.close();
                    exportAudioCtxRef.current = null;
                }
            };

            mediaRecorderRef.current = recorder;
            
            exportStartTimeRef.current = performance.now();
            recorder.start();
            source.start(0);
            
        } catch (e) {
            console.error("Export failed", e);
            setIsExporting(false);
            alert("Export failed. See console.");
        }
    };

    const stopRecording = () => {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
            mediaRecorderRef.current.stop();
        }
    };
    
    // Draw initial frame and handle manual toggles (like captions) while paused
    useEffect(() => {
        if (assetsLoaded && !isPlaying && !isExporting) {
            drawFrame(currentTime);
        }
    }, [assetsLoaded, drawFrame, currentTime, isPlaying, isExporting, showCaptions]);


    const canvasWidth = state.aspectRatio === 'landscape' ? 1920 : 1080;
    const canvasHeight = state.aspectRatio === 'landscape' ? 1080 : 1920;
    const containerAspect = state.aspectRatio === 'landscape' ? 'aspect-video' : 'aspect-[9/16] max-w-[400px] mx-auto';

    return (
        <div className="flex flex-col gap-6">
            <div className={`bg-black border border-gray-800 rounded-xl overflow-hidden shadow-2xl relative ${containerAspect} group transition-all duration-500`}>
                {/* Canvas */}
                <canvas 
                    ref={canvasRef} 
                    width={canvasWidth} 
                    height={canvasHeight} 
                    className="w-full h-full object-contain bg-black"
                />
                
                {/* DOM Audio for Preview only */}
                {state.audioUrl && (
                    <audio 
                        ref={audioRef} 
                        src={state.audioUrl} 
                        onEnded={() => setIsPlaying(false)}
                    />
                )}

                {/* Loading Overlay */}
                {!assetsLoaded && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/80 z-20">
                        <div className="text-blue-400 flex flex-col items-center gap-2">
                             <Loader2 className="w-8 h-8 animate-spin" />
                             <span>Loading Assets...</span>
                        </div>
                    </div>
                )}
                
                {/* Exporting Overlay */}
                {isExporting && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/60 z-30 backdrop-blur-sm">
                        <div className="text-red-500 flex flex-col items-center gap-2">
                             <div className="w-12 h-12 rounded-full border-4 border-t-red-500 border-red-900/50 animate-spin"></div>
                             <span className="font-bold text-xl tracking-wider">RENDERING VIDEO...</span>
                             <span className="text-gray-300 font-mono text-sm">{Math.round(currentTime)}s / {Math.round(duration)}s</span>
                        </div>
                    </div>
                )}

                {/* Controls */}
                <div className={`absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/90 to-transparent p-6 transition-opacity duration-300 ${isPlaying || isExporting ? 'opacity-0 group-hover:opacity-100' : 'opacity-100'}`}>
                     <div className="flex items-center justify-between">
                        <div className="flex items-center gap-4">
                            <button 
                                onClick={togglePlay} 
                                disabled={isExporting}
                                className="p-3 bg-white text-black rounded-full hover:bg-gray-200 transition disabled:opacity-50"
                            >
                                {isPlaying ? <Pause className="w-6 h-6 fill-current"/> : <Play className="w-6 h-6 fill-current ml-1"/>}
                            </button>
                            <span className="text-sm font-mono text-gray-300">
                                {formatTime(currentTime)} / {formatTime(duration)}
                            </span>
                        </div>
                        <div className="flex gap-2">
                             <button 
                                onClick={() => setShowCaptions(!showCaptions)} 
                                className={`p-2 rounded-lg transition ${showCaptions ? 'bg-white/20 text-white' : 'hover:bg-white/10 text-gray-400'}`}
                                title="Toggle Captions"
                             >
                                <Captions className="w-5 h-5" />
                             </button>
                             <button onClick={handleReplay} disabled={isExporting} className="p-2 hover:bg-white/10 rounded-lg text-white disabled:opacity-50">
                                <RefreshCw className="w-5 h-5" />
                             </button>
                             <button 
                                onClick={startExport} 
                                disabled={isExporting || !assetsLoaded}
                                className={`flex items-center gap-2 px-4 py-2 rounded-lg font-medium transition ${isExporting ? 'bg-gray-700 text-gray-400 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-500 text-white'}`}
                             >
                                <Download className="w-4 h-4" />
                                {isExporting ? 'Rendering...' : 'Export Video'}
                             </button>
                        </div>
                     </div>
                     {/* Progress Bar */}
                     <div className="w-full h-2 bg-gray-700 mt-4 rounded-full overflow-hidden cursor-pointer hover:h-3 transition-all" onClick={handleSeek}>
                         <div className="h-full bg-blue-500" style={{ width: `${(currentTime/duration)*100}%` }}></div>
                     </div>
                </div>
            </div>

            {/* Timeline View */}
            <div className="bg-[#18181b] rounded-xl p-6 border border-gray-800 w-full">
                <h3 className="text-lg font-semibold mb-4 flex items-center gap-2"><CheckCircle2 className="w-5 h-5 text-green-400"/> Generated Plan</h3>
                <div className="space-y-4 max-h-96 overflow-y-auto pr-2">
                    {state.script?.sentences.map((sent, i) => {
                        const asset = state.assets?.find(a => a.sentence_index === i);
                        return (
                            <div key={i} className={`p-4 rounded-lg border flex gap-4 ${currentTime >= (state.timings?.[i]?.start_time || 0) && currentTime < (state.timings?.[i]?.end_time || 0) ? 'bg-blue-900/20 border-blue-500/50' : 'bg-black/20 border-gray-800'}`}>
                                <div className={`w-24 bg-gray-900 rounded overflow-hidden flex-shrink-0 relative ${state.aspectRatio === 'landscape' ? 'aspect-video' : 'aspect-[9/16] w-12'}`}>
                                    {asset?.visual_type === 'image' ? (
                                        <img src={asset.file_url} className="w-full h-full object-cover" />
                                    ) : (
                                        asset?.file_url ? <video src={asset.file_url} className="w-full h-full object-cover" muted preload="metadata" /> : <div className="w-full h-full bg-black/50 flex items-center justify-center text-xs text-gray-500">No Asset</div>
                                    )}
                                    <div className="absolute bottom-1 right-1 bg-black/60 px-1 rounded text-[10px] text-white flex items-center gap-1">
                                        {asset?.visual_type === 'video' ? <Video className="w-3 h-3"/> : <ImageIcon className="w-3 h-3"/>}
                                    </div>
                                </div>
                                <div>
                                    <p className="text-gray-300 text-sm leading-relaxed">{sent}</p>
                                    <div className="flex gap-4 mt-2 text-xs text-gray-500">
                                        <span className="flex items-center gap-1"><Music className="w-3 h-3"/> {state.timings?.[i]?.duration.toFixed(1)}s</span>
                                        <span className="uppercase tracking-wider opacity-70">{state.shotlist?.[i]?.shot_type}</span>
                                        <span className="opacity-70">{asset?.source === 'ai_generated' ? 'Gemini Image' : 'Pexels Stock'}</span>
                                    </div>
                                </div>
                            </div>
                        )
                    })}
                </div>
            </div>
        </div>
    );
};

// --- Custom Hooks ---

function formatTime(seconds: number) {
    if (!seconds) return "0:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

const root = createRoot(document.getElementById('root')!);
root.render(<App />);
