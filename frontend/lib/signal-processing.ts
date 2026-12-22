import {default as fftjs} from "fft.js"
import {default as fili} from "fili"



export type FFTOutput = {
    /** Real frequency spectrum */
    spectrum: Float32Array;

    /** Frequencies for the spectrum */
    f_axis:   Float32Array;

    /** Complex one-sided non-symmetric */
    fftoutput: Float32Array;
}

export type STFTOutput = {
    /** Complex one-sided non-symmetric spectrum per frame */
    frames: Float32Array[];

    /** Frequencies for the one-sided spectrum */
    f_axis: Float32Array;

    /** Time axis (seconds from start) */
    t_axis: Float32Array;

    /** FFT length */
    n_fft: number;

    /** Frame size */
    window_size: number;

    /** Hop size between frames */
    hop_size: number;

    /** Analysis/synthesis window or null if none is used */
    window: Float32Array|null;

    /** Original signal length */
    signal_length: number;

    /** Sampling rate */
    fs: number;
}

export function fft(signal:Float32Array, fs:number): FFTOutput {
    signal = pad_to_next_power_of_two(signal)
    const n: number = signal.length

    const f = new fftjs(n);
    const fftoutput = new Float32Array(n * 2)
    f.realTransform(fftoutput, signal)
    f.completeSpectrum(fftoutput);

    const f_axis   = new Float32Array(n/2)
    const spectrum = new Float32Array(n/2)
    for(let i:number = 0; i < f_axis.length; i++) {
        spectrum[i] = Math.hypot(fftoutput[i*2]!, fftoutput[i*2+1]!)
        f_axis[i] = i / f_axis.length  * fs/2;
    }
    return {spectrum, f_axis, fftoutput:fftoutput.slice(0,n)}
}

/** Short-time Fourier transform */
export function stft(
    signal:      Float32Array,
    fs:          number,
    window_size: number = 1024,
    hop_size:    number = 256,
    n_fft:       number = 1024,
    windowtype:  'hann'|null = 'hann',
    frame_start: number = 0,
    frame_end:   number|undefined = undefined,
): STFTOutput | Error {
    if(window_size <= 0 || hop_size <= 0 || n_fft <= 0)
        return new Error('stft: window_size, hop_size, n_fft must be > 0')
    if(n_fft < window_size)
        return new Error('stft: n_fft must be >= window_size')
    if(signal.length == 0)
        return new Error('stft: signal is empty')
    if(!is_power_of_two(n_fft))
        return new Error('stft: n_fft must be a power of two')

    const window: Float32Array|null = 
        windowtype == 'hann' ? create_hann_window(window_size) : null;
    const window_sum: number = compute_window_sum(window) ?? 1
    const frame_count: number = 
        compute_frame_count_for_stft(signal.length, window_size, hop_size)
    const selected_frame_end: number = frame_end ?? frame_count
    if(frame_start < 0 || frame_start > frame_count)
        return new Error('stft: frame_start out of range')
    if(selected_frame_end < 0 || selected_frame_end > frame_count)
        return new Error('stft: frame_end out of range')
    if(selected_frame_end <= frame_start)
        return new Error('stft: empty frame range')

    const selected_frame_count: number = selected_frame_end - frame_start

    const padded_length: number =
        (frame_count - 1) * hop_size + window_size
    const padded_signal: Float32Array = new Float32Array(padded_length)
    padded_signal.set(signal, 0)

    const fft_engine = new fftjs(n_fft)
    const frames: Float32Array[] = []
    for(
        let frame_index:number = frame_start;
        frame_index < selected_frame_end;
        frame_index++
    ) {
        const start: number = frame_index * hop_size
        const frame_padded: Float32Array = new Float32Array(n_fft)

        for(let i:number = 0; i < window_size; i++) 
            frame_padded[i] = padded_signal[start + i]! * (window? window[i]! : 1)

        const fftoutput: Float32Array = new Float32Array(n_fft * 2)
        fft_engine.realTransform(fftoutput, frame_padded)
        const frame: Float32Array = 
            signal_scale( fftoutput.slice(0, n_fft), 1/window_sum )
        frames.push(frame)
    }

    const f_axis: Float32Array = new Float32Array(n_fft / 2)
    for(let i:number = 0; i < f_axis.length; i++)
        f_axis[i] = i / (f_axis.length - 1) * fs / 2

    const t_axis: Float32Array = new Float32Array(selected_frame_count)
    for(let i:number = 0; i < selected_frame_count; i++)
        t_axis[i] = (i + frame_start) * hop_size / fs

    return {
        frames,
        f_axis,
        t_axis,
        n_fft,
        window_size,
        hop_size,
        window,
        signal_length: signal.length,
        fs,
    }
}

/** Compute 2D FFT for real-valued inputs. */
export function fft2d(
    input: Float32Array[],
): Float32Array[] | Error {
    if(input.length == 0)
        return new Error('fft2d: input is empty')

    const row_count: number = input.length
    const col_count: number = input[0]?.length ?? 0
    if(col_count == 0)
        return new Error('fft2d: input has empty rows')

    for(const row of input)
        if(row.length != col_count)
            return new Error('fft2d: rows must have equal length')

    const row_fft: Float32Array[] = _fft_2d_rows(input)
    return _fft_2d_columns(row_fft)
}

/** Inverse short-time Fourier transform */
export function istft(stft_output: STFTOutput): Float32Array | Error {
    if(stft_output.frames.length == 0)
        return new Error('istft: stft_output.frames is empty')
    if(stft_output.n_fft < stft_output.window_size)
        return new Error('istft: n_fft must be >= window_size')

    const frame_count: number = stft_output.frames.length
    const output_length: number =
        (frame_count - 1) * stft_output.hop_size + stft_output.window_size
    const output: Float32Array = new Float32Array(output_length)
    const window_sqsum: Float32Array = new Float32Array(output_length)
    const fft_engine = new fftjs(stft_output.n_fft)
    
    const window_sum: number = compute_window_sum(stft_output.window)

    for(let frame_index:number = 0; frame_index < frame_count; frame_index++) {
        let spectrum: Float32Array = new Float32Array(stft_output.n_fft *2)
        spectrum.set(stft_output.frames[frame_index]!)
        fft_engine.completeSpectrum(spectrum)
        
        spectrum = signal_scale( spectrum, window_sum )
        
        if(spectrum.length != stft_output.n_fft * 2)
            return new Error('istft: invalid spectrum length')

        const ifftoutput: Float32Array =
            new Float32Array(stft_output.n_fft * 2)
        fft_engine.inverseTransform(ifftoutput, spectrum)

        const frame: Float32Array =
            fft_engine.fromComplexArray(ifftoutput, undefined)

        const start: number = frame_index * stft_output.hop_size
        for(let i:number = 0; i < stft_output.window_size; i++) {
            const window_i: number = stft_output.window? stft_output.window[i]! : 1
            const value: number = frame[i]! * window_i
            const index: number = start + i
            output[index]! += value
            window_sqsum[index]! += window_i! * window_i!
        }
    }

    if(stft_output.window != null)
        for(let i:number = 0; i < output.length; i++)
            if(window_sqsum[i]! > 0)
                output[i] = output[i]! / window_sqsum[i]!

    return output.slice(0, stft_output.signal_length)
}


function ifft(fftoutput:Float32Array, n:number): Float32Array {
    const nfft: number = fftoutput.length
    const f = new fftjs(nfft);

    const complete_fftspectrum = new Float32Array(nfft*2);
    complete_fftspectrum.set(fftoutput)
    f.completeSpectrum(complete_fftspectrum)

    const ifftoutput = new Float32Array(nfft*2)
    f.inverseTransform(ifftoutput, complete_fftspectrum)

    return Float32Array.from(f.fromComplexArray(ifftoutput, undefined)).slice(0, n)
}


export function bandpass_filter(
    signal: Float32Array, 
    fs:     number, 
    f_min:  number, 
    f_max:  number,
): Float32Array {
    const n: number = signal.length;
    signal = reflect_pad_and_taper_signal_both_sides(signal, fs, 3, 10)

    const fftresult:FFTOutput = fft(signal, fs)

    const f_per_index: number = fs / 2 / fftresult.spectrum.length;
    // NOTE: *2 because FFTOutput.fftoutput is complex, i.e two numbers per value
    const index0: number = Math.round(f_min / f_per_index) * 2
    const index1: number = Math.round(f_max / f_per_index) * 2 +2

    fftresult.fftoutput.fill(0, 0, index0)
    fftresult.fftoutput.fill(0, index1)
    const ifftresult:Float32Array = ifft(fftresult.fftoutput, signal.length)

    return trim_both_sides(ifftresult, n)
    // const padded: number = ifftresult.length - n
    // return ifftresult.slice(padded/2, ifftresult.length - padded/2)
}


export function bandpass_filter_fir(
    signal: Float32Array, 
    fs:     number, 
    f_min:  number, 
    f_max:  number,
    order:  number = 100
): Float32Array {
    if(f_min <= 0 && f_max > fs/2)
        return signal

    const n: number = signal.length;
    signal = reflect_pad_and_taper_signal_both_sides(signal, fs, 3, 10)

    const fir_calculator = new fili.FirCoeffs();
    let fir_coeffs: unknown;
    if(f_min <= 0)
        fir_coeffs = fir_calculator.lowpass({
            order: order,
            Fs:    fs,
            Fc:    f_max,
        });
    
    else if(f_max > fs/2)
        fir_coeffs = fir_calculator.highpass({
            order: order,
            Fs:    fs,
            Fc:    f_min,
        });
    else
        fir_coeffs = fir_calculator.bandpass({
            order: order,
            Fs:    fs,
            F1:    f_min,
            F2:    f_max,
        });
    const fir_filter = new fili.FirFilter(fir_coeffs);
    const output: number[] = fir_filter.simulate(signal)
    
    return trim_both_sides(Float32Array.from(output), n)
}

export function lowpass_filter_fir(
    signal: Float32Array, 
    fs:     number, 
    f_max:  number,
    order:  number = 100
): Float32Array {
    const n: number = signal.length;
    signal = reflect_pad_and_taper_signal_both_sides(signal, fs, 3, 10)

    const fir_calculator = new fili.FirCoeffs();
    const fir_coeffs = fir_calculator.lowpass({
        order: order,
        Fs:    fs,
        Fc:    f_max,
    });
    const fir_filter = new fili.FirFilter(fir_coeffs);
    const output: number[] = fir_filter.simulate(signal)
    
    return trim_both_sides(Float32Array.from(output), n)
}







export function next_power_of_two(i:number): number {
    return 2 ** Math.ceil( Math.log2(i) )
}

function is_power_of_two(i: number): boolean {
    return next_power_of_two(i) == i
}

function pad_to_next_power_of_two(x:Float32Array): Float32Array {
    const n: number = next_power_of_two(x.length)
    if(n == x.length)
        return x;

    const y = new Float32Array(n)
    y.set(x, 0)
    y.fill(0, x.length)
    return y;
}

/** FFT on rows of a 2D array (real input). */
function _fft_2d_rows(
    input: Float32Array[],
): Float32Array[] {
    const col_count: number = input[0]?.length ?? 0
    const row_fft: Float32Array[] = []
    for(const row of input) {
        const complex_row: Float32Array = new Float32Array(col_count * 2)
        for(let i:number = 0; i < col_count; i++)
            complex_row[i * 2] = row[i]!

        row_fft.push(fft_1d_complex(complex_row))
    }

    return row_fft
}

/** FFT on columns of a 2D array (complex input). */
function _fft_2d_columns(
    row_fft: Float32Array[],
): Float32Array[] {
    const row_count: number = row_fft.length
    const col_count: number = (row_fft[0]?.length ?? 0) / 2
    const output: Float32Array[] = []
    for(let row_index:number = 0; row_index < row_count; row_index++)
        output.push(new Float32Array(col_count * 2))

    for(let col_index:number = 0; col_index < col_count; col_index++) {
        const column_input: Float32Array = new Float32Array(row_count * 2)
        for(let row_index:number = 0; row_index < row_count; row_index++) {
            const row: Float32Array = row_fft[row_index]!
            column_input[row_index * 2] = row[col_index * 2]!
            column_input[row_index * 2 + 1] = row[col_index * 2 + 1]!
        }

        const column_output: Float32Array = fft_1d_complex(column_input)

        for(let row_index:number = 0; row_index < row_count; row_index++) {
            const output_row: Float32Array = output[row_index]!
            output_row[col_index * 2] = column_output[row_index * 2]!
            output_row[col_index * 2 + 1] =
                column_output[row_index * 2 + 1]!
        }
    }

    return output
}

/** Compute 1D FFT for complex input. */
function fft_1d_complex(input: Float32Array): Float32Array {
    const length: number = input.length / 2
    if(is_power_of_two(length)) {
        const fft_engine = new fftjs(length)
        const output: Float32Array = new Float32Array(length * 2)
        fft_engine.transform(output, input)
        return output
    }

    return compute_dft_complex(input)
}

/** Compute DFT for complex input. */
function compute_dft_complex(input: Float32Array): Float32Array {
    const length: number = input.length / 2
    const output: Float32Array = new Float32Array(input.length)
    const coefficient: number = -2 * Math.PI / length

    for(let k:number = 0; k < length; k++) {
        let sum_real: number = 0
        let sum_imag: number = 0
        for(let n:number = 0; n < length; n++) {
            const real: number = input[n * 2]!
            const imag: number = input[n * 2 + 1]!
            const angle: number = coefficient * k * n
            const cos_value: number = Math.cos(angle)
            const sin_value: number = Math.sin(angle)
            sum_real += real * cos_value - imag * sin_value
            sum_imag += real * sin_value + imag * cos_value
        }
        output[k * 2] = sum_real
        output[k * 2 + 1] = sum_imag
    }

    return output
}

function taper_and_pad_signal_both_sides(
    x:                Float32Array, 
    fs:               number, 
    seconds_to_taper: number,
    seconds_to_pad:   number,
): Float32Array {
    const taper_samples: number = Math.max(0, Math.round(seconds_to_taper * fs));
    const pad_samples: number   = Math.max(0, Math.round(seconds_to_pad * fs));

    const output = new Float32Array(pad_samples + x.length + pad_samples);

    output.set(x, pad_samples);

    if(taper_samples > 0) {
        const n: number = Math.min(taper_samples, x.length);

        // Hann half-window fade in
        for (let i:number = 0; i < n; i++) {
            const w: number = 0.5 * (1 - Math.cos(Math.PI * i / n));
            output[pad_samples + i]! *= w;
        }

        // Hann half-window fade out
        for (let i:number = 0; i < n; i++) {
            const w: number = 0.5 * (1 - Math.cos(Math.PI * (n - i) / n));
            output[pad_samples + x.length - n + i]! *= w;
        }
    }

    return output;
}

function reflect_pad_and_taper_signal_both_sides(
    x:                Float32Array,
    fs:               number,
    seconds_to_taper: number,
    seconds_to_pad:   number,
): Float32Array {
    const taper_samples: number = Math.max(0, Math.round(seconds_to_taper * fs));
    const pad_samples: number   = Math.max(0, Math.round(seconds_to_pad * fs));

    const output = new Float32Array(pad_samples + x.length + pad_samples);

    // reflect-pad left
    for(let i:number = 0; i < pad_samples; i++) {
        const j: number = Math.min(i + 1, x.length - 1);
        output[pad_samples - 1 - i]! = x[j]!;
    }

    // center
    output.set(x, pad_samples);

    // reflect-pad right
    for(let i:number = 0; i < pad_samples; i++) {
        const j: number = Math.max(0, x.length - 2 - i);
        output[pad_samples + x.length + i]! = x[j]!;
    }

    if(taper_samples > 0) {
        const n: number = Math.min(taper_samples, output.length);

        // Hann half-window fade in
        for(let i:number = 0; i < n; i++) {
            const w: number = 0.5 * (1 - Math.cos(Math.PI * i / n));
            output[i]! *= w;
        }

        // Hann half-window fade out
        for(let i:number = 0; i < n; i++) {
            const w: number = 0.5 * (1 - Math.cos(Math.PI * (n - i) / n));
            output[output.length - n + i]! *= w;
        }
    }

    return output;
}

/** Slice the input left and right so that the result is of length `to_size` */
export function trim_both_sides(signal:Float32Array, to_size:number): Float32Array {
    const n_to_trim: number = signal.length - to_size
    if(n_to_trim <= 0)
        return signal;

    const trim_left: number = Math.floor(n_to_trim / 2)
    const trim_right: number = n_to_trim - trim_left
    return signal.slice(trim_left, -trim_right)
}



export function compute_envelope(
    signal: Float32Array, 
    fs:     number,
    f_min:  number,
    f_max:  number,
): Float32Array {
    signal = bandpass_filter_fir(
        signal, 
        fs, 
        f_min, 
        f_max, 
        /*order=*/50
    )

    for(let i:number = 0; i < signal.length; i++) 
        signal[i] = Math.abs(signal[i]!)

    // TODO: lowpass filter
    //signal = lowpass_filter_fir(signal, fs, /*f_max=*/1, /*order=*/50)

    for(let i:number = 0; i < signal.length; i++) 
        signal[i] = Math.log1p(signal[i]!)

    return signal;
}


export type FrequencyBand = {
    min: number;
    max: number;
}


/** Compute how much a frequency band contributes to the total signal */
export function compute_band_power_ratio(
    signal:           Float32Array,
    fs:               number,
    window:           number,
    numerator_band:   FrequencyBand,
    denominator_band: FrequencyBand = {min:0, max:Infinity}
): Float32Array {
    if(signal.length == 0 || window <= 0)
        return new Float32Array(0)

    // no overlap
    const hop:  number = window
    const nfft: number = next_power_of_two(window)
    const stft_output: STFTOutput|Error = stft(signal, fs, window, hop, nfft)
    if(stft_output instanceof Error)
        // should not happen
        return new Float32Array(0)
    
    
    const ratios: number[] = []
    for(let i:number = 0; i < stft_output.frames.length; i++) {
        const frame: Float32Array = complex2real( stft_output.frames[i]! )

        let sum_denominator: number = 0;
        let sum_numerator:   number = 0;
        for(let j:number = 0; j < stft_output.f_axis.length; j++) {
            const value:number = frame[j] ?? 0

            const f:number = stft_output.f_axis[j]!
            if(numerator_band.min <= f && f <= numerator_band.max)
                sum_numerator += value;
            
            if(denominator_band.min <= f && f <= denominator_band.max)
                sum_denominator += value;
        }
        const ratio: number = 
            (sum_denominator > 0) ? sum_numerator / sum_denominator : 0
        ratios.push(ratio)
    }

    return Float32Array.from(ratios)
}


export function complex2real(complex:Float32Array): Float32Array {
    const real = new Float32Array(complex.length / 2)
    for(let i:number = 0; i < real.length; i++)
        real[i] = Math.hypot(complex[i*2]!, complex[i*2+1]!)
    return real
}



function create_hann_window(n:number): Float32Array {
    const window: Float32Array = new Float32Array(n)
    if(n == 1) {
        window[0] = 1
        return window
    }

    for(let i:number = 0; i < n; i++)
        window[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)))
    return window
}

function compute_frame_count_for_stft(
    signal_length: number,
    window_size: number,
    hop_size: number,
): number {
    if(signal_length <= window_size)
        return 1

    const remaining: number = signal_length - window_size
    return Math.floor(remaining / hop_size) + 1 +
        (remaining % hop_size == 0 ? 0 : 1)
}

function compute_window_sum(window: Float32Array|null): number {
    if(window == null)
        return 1

    let sum: number = 0
    for(const value of window)
        sum += value
    return sum
}


export function median(x: number[]|Float32Array): number {
    if (x.length === 0)
        return NaN;
  
    const a:number[] = Array.from(x).sort((p, q) => p - q);
    const mid:number = a.length >> 1;
  
    return a.length % 2? a[mid]! : (a[mid - 1]! + a[mid]!) / 2;
}


type MinMax = {min:number, max:number}

export function percentile_of_window_min_max(
    x:          number[], 
    windowsize: number,
    percent:    number,
): MinMax|Error {
    if(x.length == 0)
        return new Error('Empty input')

    const per_window_max:number[] = []
    const per_window_min:number[] = []
    for(let i:number = 0; i < x.length; i += windowsize) {
        let max_value:number = -Infinity
        let min_value:number = Infinity


        for(let j:number = 0; j < windowsize; j++) {
            const value:number|undefined = x[i+j]
            if(value === undefined)
                break
            
            max_value = Math.max(max_value, value)
            min_value = Math.min(min_value, value)
        }

        per_window_max.push(max_value)
        per_window_min.push(min_value)
    }
    
    return {
        min: percentile(per_window_min, 100-percent),
        max: percentile(per_window_max, percent),
    }
}


/** Compute the value greater than k percent of all values in x */
export function percentile(x: number[]|Float32Array, k:number): number {
    if (x.length === 0) 
        return NaN;

    const a: number[] = Array.from(x).sort((a, b) => a - b);
    const p: number = Math.min(100, Math.max(0, k));
    const index: number = (p / 100) * (a.length - 1);
  
    const lo: number = Math.floor(index);
    const hi: number = Math.ceil(index);
  
    if(lo === hi) 
        return a[lo]!;
  
    const t: number = index - lo;
    return a[lo]! * (1 - t) + a[hi]! * t;
}

  
export function signal_add_scalar(x: Float32Array, scalar: number): Float32Array {
    const output = new Float32Array(x.length)
    for(let i:number = 0; i < x.length; i++)
        output[i] = x[i]! + scalar
    return output
}

export function signal_scale(x: Float32Array, scale: number): Float32Array {
    const output = new Float32Array(x.length)
    for(let i:number = 0; i < x.length; i++)
        output[i] = x[i]! * scale
    return output
}

export function signal_abs(x: Float32Array): Float32Array {
    const output = new Float32Array(x.length)
    for(let i:number = 0; i < x.length; i++)
        output[i] = Math.abs(x[i]!)
    return output
}

export function signal_clip(x: Float32Array, min:number, max:number): Float32Array {
    const output = new Float32Array(x.length)
    for(let i:number = 0; i < x.length; i++)
        output[i] = Math.max( Math.min(x[i]!, max), min )
    return output
}



/** Resize a 1D signal to a new size via cubic interpolation */
export function signal_cubic_interpolate_to_length(
    x: Float32Array, 
    n: number,
): Float32Array {
    if(n <= 0 || x.length == 0)
        return new Float32Array(0)

    if(n == 1)
        return Float32Array.of(x[0] ?? 0)

    if(x.length == 1)
        return new Float32Array(n).fill(x[0] ?? 0)

    if(x.length == 2)
        return signal_linear_interpolate_to_length(x, n)

    const output: Float32Array = new Float32Array(n)
    const second_derivative: Float32Array =
        compute_natural_cubic_second_derivative(x)

    const scale: number = (x.length - 1) / (n - 1)
    for(let i:number = 0; i < n; i++) {
        const position: number = i * scale
        const index_left: number = Math.floor(position)
        if(index_left >= x.length - 1) {
            output[i] = x[x.length - 1]!
            continue
        }

        const index_right: number = index_left + 1
        const delta: number = position - index_left
        const a: number = 1 - delta
        const b: number = delta

        output[i] =
            a * x[index_left]! +
            b * x[index_right]! +
            ((a * a * a - a) * second_derivative[index_left]! +
                (b * b * b - b) * second_derivative[index_right]!) / 6
    }

    return output
}

/** Resize a 1D signal to a new size via linear interpolation */
function signal_linear_interpolate_to_length(
    x: Float32Array,
    n: number,
): Float32Array {
    if(n <= 0 || x.length == 0)
        return new Float32Array(0)

    if(n == 1)
        return Float32Array.of(x[0] ?? 0)

    if(x.length == 1)
        return new Float32Array(n).fill(x[0] ?? 0)

    const output: Float32Array = new Float32Array(n)
    const scale: number = (x.length - 1) / (n - 1)

    for(let i:number = 0; i < n; i++) {
        const position: number = i * scale
        const index_left: number = Math.floor(position)
        if(index_left >= x.length - 1) {
            output[i] = x[x.length - 1]!
            continue
        }

        const index_right: number = index_left + 1
        const delta: number = position - index_left
        output[i] =
            x[index_left]! * (1 - delta) +
            x[index_right]! * delta
    }

    return output
}

/** Compute second derivative for natural cubic spline on uniform grid. */
function compute_natural_cubic_second_derivative(
    x: Float32Array,
): Float32Array {
    const n: number = x.length
    const second_derivative: Float32Array = new Float32Array(n)
    if(n < 3)
        return second_derivative

    const n_inner: number = n - 2
    const lower: Float32Array = new Float32Array(n_inner)
    const diagonal: Float32Array = new Float32Array(n_inner)
    const upper: Float32Array = new Float32Array(n_inner)
    const rhs: Float32Array = new Float32Array(n_inner)

    for(let i:number = 0; i < n_inner; i++) {
        lower[i] = 1
        diagonal[i] = 4
        upper[i] = 1
        rhs[i] =
            6 * (x[i + 2]! - 2 * x[i + 1]! + x[i]!)
    }

    for(let i:number = 1; i < n_inner; i++) {
        const factor: number = lower[i]! / diagonal[i - 1]!
        diagonal[i]! -= factor * upper[i - 1]!
        rhs[i]! -= factor * rhs[i - 1]!
    }

    const inner: Float32Array = new Float32Array(n_inner)
    inner[n_inner - 1] = rhs[n_inner - 1]! / diagonal[n_inner - 1]!

    for(let i:number = n_inner - 2; i >= 0; i--)
        inner[i] =
            (rhs[i]! - upper[i]! * inner[i + 1]!) / diagonal[i]!

    for(let i:number = 0; i < n_inner; i++)
        second_derivative[i + 1] = inner[i]!

    return second_derivative
}


/** Resample and normalize a seismic signal for audio playback. */
export function prepare_seismic_signal_for_audio(
    signal:   Float32Array,
    fs:       number,
    f_target: number = 8000,
): Float32Array {
    if(signal.length < 2)
        return signal

    signal = signal_add_scalar(signal, -median(signal))
    const percentile_998: number = percentile(signal_abs(signal), 99.8)

    const n: number = Math.floor(signal.length / fs * f_target)
    if(n < 512)
        return new Float32Array(0)

    signal = signal_cubic_interpolate_to_length(signal, n)
    signal = signal_scale(signal, 1 / percentile_998)
    signal = signal_clip(signal, -5, 5)

    return signal
}

