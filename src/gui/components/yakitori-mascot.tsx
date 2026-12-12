import "./yakitori-mascot.css"

export function YakitoriMascot() {
  return (
    <svg
      aria-hidden="true"
      className="yakitori-mascot"
      viewBox="0 0 128 128"
      fill="#fff8e6"
      stroke="#392721"
      strokeWidth="3.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse
        className="yakitori-shadow"
        cx="57"
        cy="119"
        rx="37"
        ry="5"
        fill="#291a1452"
        stroke="none"
      />
      <g className="yakitori-bird">
        <g fill="#f9ac39">
          <path d="M34 103c-2 5-11 8-10 13 1 4 18 4 22-1l-1-10Z" />
          <path d="M65 106v9c3 5 22 5 22 0 0-4-9-6-10-12Z" />
        </g>
        {/* Comb, kerchief tails and the wing behind the body. */}
        <path
          fill="#eb5140"
          d="M39 29C24 17 37 7 45 16 43 3 59 3 58 16 69 4 79 18 64 27Z"
        />
        <path fill="#e24a37" d="M23 66Q7 60 5 68l7 5-8 9q13 6 24-5Z" />
        <g className="yakitori-wave">
          <path d="M25 73C14 72 1 85 7 93q3 4 9 0c-1 7 12 6 18-3" />
          <path d="m15 93 3-4" strokeWidth="2.6" />
        </g>
        <path d="M16 65C16 37 29 21 54 21c25 0 39 17 39 43 0 11 6 21 1 32-5 11-19 16-39 16-28 0-44-9-42-28Z" />
        <path
          stroke="none"
          fill="#f4d9aa"
          d="M18 77q1 28 41 28 20 0 35-15-2 20-39 20-49 0-37-33Z"
        />
        <g>
          <g fill="#f8a186" stroke="none">
            <ellipse cx="30" cy="60" rx="7.2" ry="4.4" />
            <ellipse cx="81" cy="60" rx="7.2" ry="4.4" />
          </g>
          <g className="yakitori-eyes" stroke="none" fill="#34221e">
            <ellipse cx="37" cy="50" rx="4.1" ry="5" />
            <ellipse cx="74" cy="50" rx="4.1" ry="5" />
          </g>
          <path
            className="yakitori-smile"
            d="M31 52q6-9 12 0m25 0q6-9 12 0"
            fill="none"
          />
          <path
            fill="#f7a334"
            strokeWidth="3"
            d="M47 56q8-11 17 0-8 12-17 0Z"
          />
        </g>
        <path fill="#e9513d" d="M17 67Q47 80 90 68l1 9Q57 95 18 77Z" />
        <path fill="#d43e2b" d="M24 73Q19 88 34 95l1-7 8 2-9-15Z" />
        <path fill="#fa6249" d="M29 68c9 1 8 14 0 14-11 0-11-15 0-14Z" />
        <path d="M45 78q11 2 19 0" stroke="#ffb295" strokeWidth="2.4" />
        <g className="yakitori-serve">
          <g transform="translate(5 -2) rotate(19 89 84)">
            <path strokeWidth="8" d="M89 106V10" />
            <path stroke="#efbc70" strokeWidth="3.5" d="M89 106V10" />
            <path fill="#cde185" d="M80 34h18v16H80z" />
            <path d="M86 37v9" stroke="#739b4e" strokeWidth="4" />
            <g fill="#ed9038">
              <path d="M78 21q0-6 7-6h9q7 1 7 8l-1 9q-1 5-8 5l-10-1q-6-1-5-8Z" />
              <path d="M77 53q1-6 7-6l11 1q7 0 7 7l-2 9q-1 6-7 5l-11-1q-7-1-6-8Z" />
            </g>
            <path
              d="M80 29q10 5 18-2l-1 6q-12 4-17-1Zm-1 31q9 5 20 0l-2 6-17-1Z"
              fill="#b84c24"
              stroke="none"
            />
            <path d="m83 23 4-2m-5 34 5-2" stroke="#ffe690" strokeWidth="3.2" />
            <path d="m96 18-2 6m3 29-3 4" stroke="#80361c" strokeWidth="3" />
          </g>
          <path d="M73 82c6-4 15-10 24-9 10 0 12 11 5 16-10 8-27 9-31 1" />
          <path stroke="#dfba87" strokeWidth="2.4" d="m94 81-3 3m-3-4-3 3" />
        </g>
      </g>
      <g className="yakitori-spark" fill="#ffc34f" stroke="none">
        <path d="M76 0q1 9 9 10-8 1-9 10-2-9-9-10 7-1 9-10Z" />
        <path d="M123 18q1 6 7 7-6 1-7 7-1-6-7-7 6-1 7-7Z" />
      </g>
    </svg>
  )
}
