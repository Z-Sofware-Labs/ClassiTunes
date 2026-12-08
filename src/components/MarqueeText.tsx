import React, { useState, useEffect, useRef, ReactNode } from 'react';

interface MarqueeTextProps {
  text?: string;
  children?: ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export const MarqueeText: React.FC<MarqueeTextProps> = ({ text, children, className, style }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [shouldAnimate, setShouldAnimate] = useState(false);

  const content = children !== undefined ? children : text;

  useEffect(() => {
    const checkOverflow = () => {
      if (containerRef.current && measureRef.current) {
        setShouldAnimate(measureRef.current.scrollWidth > containerRef.current.clientWidth + 1);
      }
    };

    checkOverflow();

    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver(checkOverflow);
      ro.observe(containerRef.current);
      return () => ro.disconnect();
    }
  }, [text, children]);

  return (
    <div className={`overflow-hidden whitespace-nowrap leading-none py-[1px] ${className}`} style={style} ref={containerRef}>
      <span className={`inline-block leading-none ${shouldAnimate ? 'animate-marquee' : ''}`}>
        <span ref={measureRef} className="inline-block">{content}</span>
        {shouldAnimate && <span className="inline-block ml-8">{content}</span>}
      </span>
    </div>
  );
};
